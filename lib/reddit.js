// Reddit support, using Reddit's official OAuth API only (https://oauth.reddit.com).
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { StoppedError, sleep } from './discord.js';

export const DEFAULT_REDDIT_API = 'https://oauth.reddit.com';
export const REDDIT_SCOPES = 'identity history edit read';

export class RedditError extends Error {
  constructor(message, { status = 0, fatal = false } = {}) {
    super(message);
    this.name = 'RedditError';
    this.status = status;
    this.fatal = fatal;
  }
}

export function cleanRedditToken(raw) {
  const token = String(raw ?? '').trim().replace(/^bearer\s+/i, '');
  if (!/^[A-Za-z0-9._~+/=-]{8,}$/.test(token)) throw new RedditError('That does not look like a Reddit token.', { status: 400 });
  return token;
}

export class RedditClient {
  #token;

  constructor(token, { apiBase = DEFAULT_REDDIT_API, sleepFn = sleep } = {}) {
    this.#token = cleanRedditToken(token);
    this.apiBase = apiBase;
    this.sleep = sleepFn;
    this.onWait = null;
  }

  async request(method, apiPath, { query, form, signal } = {}) {
    const url = new URL(this.apiBase + apiPath);
    url.searchParams.set('raw_json', '1');
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, value);
    }

    let limited = 0;
    let failures = 0;
    while (true) {
      if (signal?.aborted) throw new StoppedError();
      let res;
      let data = null;
      try {
        res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.#token}`,
            'User-Agent': 'desktop:app.callback:1.0 (personal cleanup tool)',
            ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
          },
          body: form ? new URLSearchParams(form).toString() : undefined,
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        });
        const text = await res.text();
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = null;
        }
      } catch {
        if (++failures > 4) throw new RedditError('Could not reach Reddit.', { fatal: true });
        await this.sleep(1000 * 2 ** failures, signal);
        continue;
      }

      if (res.status === 429) {
        const seconds = Number(res.headers.get('retry-after') ?? res.headers.get('x-ratelimit-reset')) || 10;
        if (++limited > 8 || seconds > 600) {
          throw new RedditError('Reddit keeps rate limiting this account. Stopped to be safe.', { status: 429, fatal: true });
        }
        this.onWait?.(`Rate limited, waiting ${Math.ceil(seconds)}s`);
        await this.sleep((seconds + 0.5) * 1000, signal);
        continue;
      }
      if (res.status >= 500) {
        if (++failures > 4) throw new RedditError(`Reddit server error (${res.status}).`, { status: res.status });
        await this.sleep(1000 * 2 ** failures, signal);
        continue;
      }
      if (res.status === 401) {
        throw new RedditError('Reddit rejected the sign-in (it expires after an hour). Log in again.', {
          status: 401,
          fatal: true,
        });
      }
      if (!res.ok) throw new RedditError(data?.message ?? `Request failed (${res.status}).`, { status: res.status });

      // Pause before the bucket runs dry instead of hitting the 429.
      const remaining = Number(res.headers.get('x-ratelimit-remaining'));
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      if (Number.isFinite(remaining) && remaining < 2 && reset > 0) {
        this.onWait?.(`Pausing for Reddit's rate limit, ${Math.ceil(reset)}s`);
        await this.sleep(Math.min(reset, 90) * 1000, signal).catch(() => {});
      }
      return data;
    }
  }
}

// ---------- filters ----------

const words = (value) =>
  (Array.isArray(value) ? value : [])
    .map((w) => String(w).trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 50);

export function normalizeRedditFilters(raw = {}) {
  const posts = raw.posts !== false;
  const comments = raw.comments !== false;
  if (!posts && !comments) throw new Error('Pick posts, comments, or both.');
  const days = raw.olderThanDays === '' || raw.olderThanDays == null ? null : Number(raw.olderThanDays);
  if (days !== null && !(Number.isFinite(days) && days >= 0)) throw new Error('Invalid age.');
  return {
    posts,
    comments,
    olderThanDays: days,
    keywords: words(raw.keywords),
    keepKeywords: words(raw.keepKeywords),
    subreddits: words(raw.subreddits).map((s) => s.replace(/^\/?r\//, '')),
  };
}

export function matchesReddit(item, f, now = Date.now()) {
  if (f.olderThanDays !== null && item.created > now - f.olderThanDays * 86_400_000) return false;
  if (f.subreddits.length && !f.subreddits.includes(item.subreddit.toLowerCase())) return false;
  const haystack = `${item.title} ${item.text}`.toLowerCase();
  if (f.keywords.length && !f.keywords.some((w) => haystack.includes(w))) return false;
  if (f.keepKeywords.some((w) => haystack.includes(w))) return false;
  return true;
}

// ---------- scan / delete ----------

function toItem(kind, data) {
  return {
    key: data.name,
    id: data.name,
    kind,
    subreddit: data.subreddit ?? '',
    title: kind === 'post' ? (data.title ?? '') : (data.link_title ?? ''),
    text: kind === 'post' ? (data.selftext ?? '') : (data.body ?? ''),
    created: Math.round((data.created_utc ?? 0) * 1000),
    score: data.score ?? 0,
    permalink: data.permalink ? `https://www.reddit.com${data.permalink}` : '',
    editable: kind === 'comment' || data.is_self === true,
  };
}

export async function scanReddit(ctx, { user, filters, found }) {
  const lists = [];
  if (filters.posts) lists.push(['post', 'submitted']);
  if (filters.comments) lists.push(['comment', 'comments']);
  for (const [kind, listing] of lists) {
    let after = null;
    do {
      ctx.progress.current = `Reading your ${kind}s`;
      const data = await ctx.client.request('GET', `/user/${encodeURIComponent(user)}/${listing}`, {
        query: { limit: 100, after, sort: 'new' },
        signal: ctx.signal,
      });
      for (const child of data?.data?.children ?? []) {
        const item = toItem(kind, child.data);
        ctx.progress.scanned++;
        if (matchesReddit(item, filters)) found.push(item);
      }
      ctx.progress.found = found.length;
      after = data?.data?.after ?? null;
      if (after) await ctx.client.sleep(ctx.delays.history, ctx.signal);
    } while (after);
  }
}

export async function removeReddit(ctx, { items, overwrite = '', onRemoved }) {
  for (const item of items) {
    if (ctx.signal.aborted) throw new StoppedError();
    ctx.progress.current = item.title || item.text.slice(0, 60) || item.id;
    try {
      if (overwrite && item.editable) {
        // Best effort: if the edit fails, the delete below still goes ahead.
        await ctx.client
          .request('POST', '/api/editusertext', {
            form: { api_type: 'json', thing_id: item.id, text: overwrite },
            signal: ctx.signal,
          })
          .catch((error) => {
            if (error instanceof StoppedError || error.fatal) throw error;
          });
      }
      await ctx.client.request('POST', '/api/del', { form: { id: item.id }, signal: ctx.signal });
      ctx.progress.removed++;
      onRemoved?.(item);
    } catch (error) {
      if (error instanceof StoppedError || error.fatal) throw error;
      if (error.status === 404) ctx.progress.skipped++;
      else {
        ctx.progress.failed++;
        ctx.log(`Could not delete ${item.id}: ${error.message}`);
      }
    }
    ctx.progress.done++;
    await ctx.client.sleep(ctx.delays.delete, ctx.signal);
  }
}

// ---------- archive ----------

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export async function writeRedditArchive(root, items, log) {
  const folder = path.join(root, `reddit-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  await mkdir(folder, { recursive: true });
  const records = items.map((i) => ({
    id: i.id,
    type: i.kind,
    subreddit: i.subreddit,
    title: i.title,
    text: i.text,
    score: i.score,
    postedAt: new Date(i.created).toISOString(),
    link: i.permalink,
  }));
  await writeFile(path.join(folder, 'reddit.json'), JSON.stringify(records, null, 2));
  const rows = records
    .map(
      (r) =>
        `<article><small>r/${escapeHtml(r.subreddit)} · ${escapeHtml(r.type)} · ${escapeHtml(r.postedAt)}</small>${
          r.title ? `<h3>${escapeHtml(r.title)}</h3>` : ''
        }<p>${escapeHtml(r.text)}</p></article>`,
    )
    .join('\n');
  await writeFile(
    path.join(folder, 'index.html'),
    `<!doctype html><meta charset="utf-8"><title>Callback Reddit archive</title>
<style>body{font:15px system-ui;max-width:760px;margin:2rem auto;padding:0 1rem}article{border-bottom:1px solid #ddd;padding:.6rem 0}p{margin:.3rem 0;white-space:pre-wrap}h3{margin:.3rem 0}small{color:#777}</style>
<h1>Callback Reddit archive (${records.length})</h1>
${rows}`,
  );
  log(`Archive saved to ${folder}`);
  return folder;
}
