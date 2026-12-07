// Pure matching logic: which messages does a set of filters select?
const DISCORD_EPOCH = 1420070400000n;
const DAY = 86_400_000;

export const TYPES = ['text', 'image', 'video', 'sound', 'file', 'link', 'embed', 'sticker'];

export function snowflakeFromMs(ms) {
  const offset = BigInt(Math.floor(ms)) - DISCORD_EPOCH;
  return (offset > 0n ? offset << 22n : 0n).toString();
}

export function msFromSnowflake(id) {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

function localDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '');
  return match ? new Date(+match[1], +match[2] - 1, +match[3]) : null;
}

const words = (list) =>
  (Array.isArray(list) ? list : []).map((word) => String(word).trim()).filter(Boolean).slice(0, 100);

const days = (value) => {
  if (value === '' || value === null || value === undefined) return null;
  const n = Number(value);
  // Refuse bad input instead of silently dropping the filter, which would widen the deletion.
  if (!Number.isFinite(n) || n < 0) throw new Error('Day counts must be zero or more.');
  return n;
};

/** Turns raw UI input into resolved filters. Throws on input that could widen a deletion. */
export function normalizeFilters(raw = {}, now = Date.now()) {
  let minMs = null;
  let maxMs = null;

  if (raw.after) {
    const date = localDay(raw.after);
    if (!date) throw new Error('Invalid "from" date.');
    minMs = date.getTime();
  }
  if (raw.before) {
    const date = localDay(raw.before);
    if (!date) throw new Error('Invalid "to" date.');
    date.setDate(date.getDate() + 1); // "to" includes that whole day
    maxMs = date.getTime();
  }

  const olderThan = days(raw.olderThanDays);
  if (olderThan !== null) maxMs = Math.min(maxMs ?? Infinity, now - olderThan * DAY);
  const newerThan = days(raw.newerThanDays);
  if (newerThan !== null) minMs = Math.max(minMs ?? -Infinity, now - newerThan * DAY);

  if (minMs !== null && maxMs !== null && minMs >= maxMs) throw new Error('That date range is empty.');

  return {
    minMs,
    maxMs,
    keywords: words(raw.keywords),
    keepKeywords: words(raw.keepKeywords),
    wholeWord: raw.wholeWord !== false,
    types: (Array.isArray(raw.types) ? raw.types : []).filter((type) => TYPES.includes(type)),
    skipPinned: raw.skipPinned !== false,
  };
}

const EXTENSIONS = {
  image: /\.(png|jpe?g|gif|webp|bmp|heic|avif|svg)$/i,
  video: /\.(mp4|mov|webm|mkv|avi|m4v)$/i,
  sound: /\.(mp3|wav|ogg|flac|m4a|aac|opus)$/i,
};

function attachmentType(attachment) {
  const mime = attachment.content_type ?? '';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'sound';
  const name = (attachment.filename ?? '').split('?')[0];
  return Object.keys(EXTENSIONS).find((type) => EXTENSIONS[type].test(name)) ?? 'file';
}

export function messageTypes(message) {
  const types = new Set();
  for (const attachment of message.attachments ?? []) types.add(attachmentType(attachment));
  for (const embed of message.embeds ?? []) {
    types.add('embed');
    if (embed.type === 'image') types.add('image');
    if (embed.type === 'video' || embed.type === 'gifv') types.add('video');
  }
  if (message.sticker_items?.length) types.add('sticker');
  if (/https?:\/\/\S+/i.test(message.content ?? '')) types.add('link');
  // "text" means plain text only: no media, links or stickers.
  if (message.content && types.size === 0) types.add('text');
  return [...types];
}

function containsAny(content, list, wholeWord) {
  return list.some((word) => {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = wholeWord ? `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])` : escaped;
    return new RegExp(pattern, 'iu').test(content);
  });
}

export function matches(message, filters) {
  const time = msFromSnowflake(message.id);
  if (filters.minMs !== null && time < filters.minMs) return false;
  if (filters.maxMs !== null && time >= filters.maxMs) return false;
  if (filters.skipPinned && message.pinned) return false;
  const content = message.content ?? '';
  if (filters.keywords.length && !containsAny(content, filters.keywords, filters.wholeWord)) return false;
  if (filters.keepKeywords.length && containsAny(content, filters.keepKeywords, filters.wholeWord)) return false;
  if (filters.types.length && !messageTypes(message).some((type) => filters.types.includes(type))) return false;
  return true;
}
