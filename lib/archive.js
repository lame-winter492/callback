// Local backup written before anything is deleted.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const CDN_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const safeName = (name) => String(name).replace(/[^\w.-]+/g, '_').slice(-80) || 'file';

async function download(url, file, signal) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !CDN_HOSTS.has(parsed.hostname)) throw new Error('not a Discord file link');
  // No Authorization header here: the CDN does not need the token.
  const res = await fetch(parsed, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  await writeFile(file, Buffer.from(await res.arrayBuffer()));
}

export async function writeArchive(root, items, { attachments, signal, log }) {
  const folder = path.join(root, new Date().toISOString().replace(/[:.]/g, '-'));
  await mkdir(folder, { recursive: true });

  const records = items.map((item) => ({
    id: item.id,
    channelId: item.channelId,
    channel: item.where,
    sentAt: new Date(item.timestamp).toISOString(),
    content: item.content,
    attachments: item.attachments.map((a) => ({ ...a })),
    ...(item.emoji ? { reaction: item.emoji } : {}),
  }));

  if (attachments) {
    await mkdir(path.join(folder, 'files'), { recursive: true });
    let missed = 0;
    for (const record of records) {
      for (const [index, attachment] of record.attachments.entries()) {
        const name = `${record.id}-${index}-${safeName(attachment.filename)}`;
        try {
          await download(attachment.url, path.join(folder, 'files', name), signal);
          attachment.savedAs = `files/${name}`;
        } catch (error) {
          if (signal.aborted) throw error;
          missed++;
        }
      }
    }
    // The user asked for the files to be kept, so do not delete the originals without them.
    if (missed) {
      throw new Error(`${missed} attachment(s) could not be saved, so nothing was deleted. Untick "include files" to continue without them.`);
    }
  }

  await writeFile(path.join(folder, 'messages.json'), JSON.stringify(records, null, 2));

  const rows = records
    .map((r) => {
      const files = r.attachments
        .map((a) => `<div><a href="${escapeHtml(a.savedAs ?? a.url)}">${escapeHtml(a.filename)}</a></div>`)
        .join('');
      const reaction = r.reaction ? `<div>Your reaction: ${escapeHtml(r.reaction)}</div>` : '';
      return `<article><small>${escapeHtml(r.channel)} · ${escapeHtml(r.sentAt)}</small><p>${escapeHtml(r.content)}</p>${files}${reaction}</article>`;
    })
    .join('\n');
  await writeFile(
    path.join(folder, 'index.html'),
    `<!doctype html><meta charset="utf-8"><title>Callback archive</title>
<style>body{font:15px system-ui;max-width:760px;margin:2rem auto;padding:0 1rem}article{border-bottom:1px solid #ddd;padding:.6rem 0}p{margin:.3rem 0;white-space:pre-wrap}small{color:#777}</style>
<h1>Callback archive (${records.length})</h1>
${rows}`,
  );
  log(`Archive saved to ${folder}`);
  return folder;
}
