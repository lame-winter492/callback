// Reads the messages out of a Discord data package (.zip) without dependencies.
import { open } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

const MAX_ENTRY = 256 * 1024 * 1024;

async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) throw new Error('The zip file is truncated.');
  return buffer;
}

export async function listEntries(handle) {
  const { size } = await handle.stat();
  if (size < 22) throw new Error('That is not a zip file.');
  const tailLength = Math.min(size, 65_557);
  const tail = await readAt(handle, size - tailLength, tailLength);
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error('That is not a zip file.');

  let count = tail.readUInt16LE(end + 10);
  let length = tail.readUInt32LE(end + 12);
  let offset = tail.readUInt32LE(end + 16);

  // Zip64, used by large packages.
  if (count === 0xffff || length === 0xffffffff || offset === 0xffffffff) {
    if (end < 20 || tail.readUInt32LE(end - 20) !== 0x07064b50) throw new Error('Unsupported zip file.');
    const record = await readAt(handle, Number(tail.readBigUInt64LE(end - 12)), 56);
    count = Number(record.readBigUInt64LE(32));
    length = Number(record.readBigUInt64LE(40));
    offset = Number(record.readBigUInt64LE(48));
  }

  const directory = await readAt(handle, offset, length);
  const entries = new Map();
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (directory.readUInt32LE(at) !== 0x02014b50) throw new Error('The zip file is damaged.');
    const method = directory.readUInt16LE(at + 10);
    let compressed = directory.readUInt32LE(at + 20);
    const uncompressed = directory.readUInt32LE(at + 24);
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    let local = directory.readUInt32LE(at + 42);
    const name = directory.toString('utf8', at + 46, at + 46 + nameLength);

    // Zip64 extra field holds whichever values overflowed, in a fixed order.
    let extra = at + 46 + nameLength;
    const extraEnd = extra + extraLength;
    while (extra + 4 <= extraEnd) {
      const id = directory.readUInt16LE(extra);
      const fieldLength = directory.readUInt16LE(extra + 2);
      if (id === 1) {
        let field = extra + 4;
        if (uncompressed === 0xffffffff) field += 8;
        if (compressed === 0xffffffff) {
          compressed = Number(directory.readBigUInt64LE(field));
          field += 8;
        }
        if (local === 0xffffffff) local = Number(directory.readBigUInt64LE(field));
      }
      extra += 4 + fieldLength;
    }

    entries.set(name, { method, compressed, local });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

export async function readEntry(handle, entry) {
  if (entry.compressed > MAX_ENTRY) throw new Error('A file inside the zip is too large.');
  const header = await readAt(handle, entry.local, 30);
  const start = entry.local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  const data = await readAt(handle, start, entry.compressed);
  if (entry.method === 0) return data.toString('utf8');
  if (entry.method === 8) return inflateRawSync(data, { maxOutputLength: MAX_ENTRY }).toString('utf8');
  throw new Error('Unsupported zip compression.');
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell.replace(/\r$/, ''));
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  const [header = [], ...body] = rows;
  return body.map((cells) => Object.fromEntries(header.map((key, i) => [key, cells[i] ?? ''])));
}

function toMessage(row, channelId) {
  const attachments = String(row.Attachments ?? '')
    .split(/\s+/)
    .filter((url) => url.startsWith('http'))
    .map((url) => ({ url, filename: url.split('?')[0].split('/').pop() }));
  return {
    id: String(row.ID),
    channel_id: channelId,
    content: String(row.Contents ?? ''),
    attachments,
    type: 0,
  };
}

export async function readDataPackage(file) {
  const handle = await open(file, 'r');
  try {
    const entries = await listEntries(handle);
    const channels = [];
    for (const [name, entry] of entries) {
      // Folder names differ by language and era, so match on the shape only.
      const match = /^(.*\/c?(\d{15,22}))\/channel\.json$/i.exec(name);
      if (!match) continue;
      const [, folder] = match;
      const json = entries.get(`${folder}/messages.json`);
      const csv = entries.get(`${folder}/messages.csv`);
      if (!json && !csv) continue;

      const info = JSON.parse(await readEntry(handle, entry));
      const id = String(info.id ?? match[2]);
      if (!/^\d{15,22}$/.test(id)) continue;

      let rows;
      if (json) {
        // IDs are bare numbers too big for JS: quote them before parsing or they get rounded.
        const text = (await readEntry(handle, json)).replace(/"ID"\s*:\s*(\d+)/g, '"ID":"$1"');
        rows = JSON.parse(text);
      } else {
        rows = parseCsv(await readEntry(handle, csv));
      }

      const messages = rows.filter((row) => /^\d{15,22}$/.test(String(row.ID))).map((row) => toMessage(row, id));
      if (!messages.length) continue;

      const server = info.guild?.name;
      const label = info.name ? `#${info.name}` : server ? `channel ${id}` : `DM ${id}`;
      channels.push({ id, name: server ? `${server} ${label}` : label, dm: !info.guild, messages });
    }
    if (!channels.length) throw new Error('No messages found. Is this your Discord data package?');
    return channels.sort((a, b) => b.messages.length - a.messages.length);
  } finally {
    await handle.close();
  }
}
