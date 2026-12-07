// X (Twitter) support. There is no free official way to delete tweets, so this works the way the
// website does: it signs in on x.com in its own window and sends X's own web requests through that
// window's session. The tweet list comes from your X data archive, because X does not offer a
// stable "list all my tweets" call.
import { open } from 'node:fs/promises';
import { StoppedError } from './discord.js';
import { listEntries, readEntry } from './datapackage.js';

// X's public web client token: the same value every browser tab sends, not a secret.
export const X_WEB_BEARER =
  'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

export class XError extends Error {
  constructor(message, { status = 0, fatal = false } = {}) {
    super(message);
    this.name = 'XError';
    this.status = status;
    this.fatal = fatal;
  }
}

/** @param transport { base, fetch, getCsrf } supplied by the desktop shell (or a test) */
export class XClient {
  #queryId = null;

  constructor({ base = 'https://x.com', fetch: send, getCsrf, sleepFn }) {
    this.base = base;
    this.send = send;
    this.getCsrf = getCsrf;
    this.sleep = sleepFn;
    this.onWait = null;
  }

  async #headers(json) {
    const csrf = await this.getCsrf();
    if (!csrf) throw new XError('Not signed in to X.', { status: 401, fatal: true });
    return {
      authorization: `Bearer ${X_WEB_BEARER}`,
      'x-csrf-token': csrf,
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-active-user': 'yes',
      ...(json ? { 'content-type': 'application/json' } : {}),
    };
  }

  async request(method, path, { json, signal } = {}) {
    let limited = 0;
    let failures = 0;
    while (true) {
      if (signal?.aborted) throw new StoppedError();
      let res;
      try {
        res = await this.send(`${this.base}${path}`, {
          method,
          headers: await this.#headers(!!json),
          body: json ? JSON.stringify(json) : undefined,
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        if (error instanceof XError) throw error;
        if (++failures > 4) throw new XError('Could not reach X.', { fatal: true });
        await this.sleep(1000 * 2 ** failures, signal);
        continue;
      }
      if (res.status === 429) {
        const reset = Number(res.headers.get('x-rate-limit-reset'));
        const seconds = reset ? Math.max(5, reset - Date.now() / 1000) : 60;
        if (++limited > 6 || seconds > 1200) {
          throw new XError('X keeps rate limiting this account. Stopped to be safe.', { status: 429, fatal: true });
        }
        this.onWait?.(`Rate limited by X, waiting ${Math.ceil(seconds)}s`);
        await this.sleep((seconds + 1) * 1000, signal);
        continue;
      }
      if (res.status >= 500) {
        if (++failures > 4) throw new XError(`X server error (${res.status}).`, { status: res.status });
        await this.sleep(1000 * 2 ** failures, signal);
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        const text = await res.text().catch(() => '');
        throw new XError(
          /\b(326|locked)\b/i.test(text)
            ? 'X has locked this account. Open X in a browser and clear the check, then try again.'
            : 'X rejected the sign-in. Log in again.',
          { status: res.status, fatal: true },
        );
      }
      const text = await res.text().catch(() => '');
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text; // HTML or script source, for the endpoint lookup
      }
      if (!res.ok) throw new XError(`Request failed (${res.status}).`, { status: res.status });
      return data;
    }
  }

  async me(signal) {
    const data = await this.request('GET', '/i/api/1.1/account/settings.json', { signal });
    if (!data?.screen_name) throw new XError('X did not say who you are.', { status: 401, fatal: true });
    return { name: data.screen_name };
  }

  /** The delete call's id changes whenever X ships a new web build, so read it from X's own scripts. */
  async deleteQueryId(signal) {
    if (this.#queryId) return this.#queryId;
    const html = await this.request('GET', '/', { signal });
    const base = new URL(this.base);
    const sources = [...String(html).matchAll(/<script[^>]+src="([^"]+\.js)"/g)]
      .map((m) => new URL(m[1], `${this.base}/`))
      .filter((u) => u.protocol === 'https:' || u.origin === base.origin)
      .filter((u) => u.hostname === 'abs.twimg.com' || u.origin === base.origin)
      .slice(0, 16);
    for (const src of sources) {
      const res = await this.send(src.toString(), { signal: AbortSignal.timeout(30_000) }).catch(() => null);
      const code = res?.ok ? await res.text().catch(() => '') : '';
      const found = /queryId:"([\w-]+)",operationName:"DeleteTweet"/.exec(code);
      if (found) return (this.#queryId = found[1]);
    }
    throw new XError("Could not find X's delete request. X may have changed its website.", { fatal: true });
  }

  async deleteTweet(id, signal) {
    const queryId = await this.deleteQueryId(signal);
    const data = await this.request('POST', `/i/api/graphql/${queryId}/DeleteTweet`, {
      json: { variables: { tweet_id: id, dark_request: false }, queryId },
      signal,
    });
    if (data?.errors?.length && !data?.data?.delete_tweet) {
      const message = data.errors[0]?.message ?? 'X refused the delete.';
      throw new XError(/not found|does not exist/i.test(message) ? 'gone' : message, { status: /not found/i.test(message) ? 404 : 400 });
    }
  }
}

// ---------- archive ----------

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

/** "Wed Oct 10 20:19:24 +0000 2018" */
export function parseXDate(text) {
  const m = /^\w{3} (\w{3}) (\d{1,2}) (\d\d):(\d\d):(\d\d) ([+-]\d{4}) (\d{4})$/.exec(String(text));
  if (!m || !(m[1] in MONTHS)) return 0;
  const [, month, day, hh, mm, ss, zone, year] = m;
  const offset = (zone[0] === '-' ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3)));
  return Date.UTC(Number(year), MONTHS[month], Number(day), Number(hh), Number(mm), Number(ss)) - offset * 60_000;
}

function toTweet(raw) {
  const t = raw.tweet ?? raw;
  const text = String(t.full_text ?? t.text ?? '');
  const id = String(t.id_str ?? t.id ?? '');
  const kind = /^RT @/.test(text) ? 'retweet' : t.in_reply_to_status_id_str ? 'reply' : 'tweet';
  return {
    key: id,
    id,
    kind,
    text,
    created: parseXDate(t.created_at),
    likes: Number(t.favorite_count) || 0,
    permalink: `https://x.com/i/status/${id}`,
  };
}

export async function readXArchive(file) {
  const handle = await open(file, 'r');
  try {
    const entries = await listEntries(handle);
    const tweets = [];
    for (const [name, entry] of entries) {
      // data/tweets.js, data/tweets-part1.js ... (some archives nest it one folder deep)
      if (!/(^|\/)data\/tweets(-part\d+)?\.js$/i.test(name)) continue;
      const source = await readEntry(handle, entry);
      const body = source.slice(source.indexOf('=') + 1).trim().replace(/;$/, '');
      // Tweet IDs are bare in the id_str fields, so plain JSON.parse keeps them exact.
      for (const raw of JSON.parse(body)) {
        const tweet = toTweet(raw);
        if (/^\d{5,25}$/.test(tweet.id)) tweets.push(tweet);
      }
    }
    if (!tweets.length) throw new Error('No tweets found. Is this your X data archive (the .zip)?');
    return tweets.sort((a, b) => b.created - a.created);
  } finally {
    await handle.close();
  }
}

// ---------- filters, scan, delete ----------

const words = (v) => (Array.isArray(v) ? v : []).map((w) => String(w).trim().toLowerCase()).filter(Boolean).slice(0, 50);

export function normalizeXFilters(raw = {}) {
  const kinds = ['tweet', 'reply', 'retweet'].filter((k) => raw[`${k}s`] !== false);
  if (!kinds.length) throw new Error('Pick at least one kind of post.');
  const days = raw.olderThanDays === '' || raw.olderThanDays == null ? null : Number(raw.olderThanDays);
  if (days !== null && !(Number.isFinite(days) && days >= 0)) throw new Error('Invalid age.');
  const keepLikes = raw.keepLikes === '' || raw.keepLikes == null ? null : Number(raw.keepLikes);
  if (keepLikes !== null && !(Number.isFinite(keepLikes) && keepLikes >= 0)) throw new Error('Invalid like count.');
  return { kinds, olderThanDays: days, keepLikes, keywords: words(raw.keywords), keepKeywords: words(raw.keepKeywords) };
}

export function matchesX(item, f, now = Date.now()) {
  if (!f.kinds.includes(item.kind)) return false;
  if (f.olderThanDays !== null && item.created > now - f.olderThanDays * 86_400_000) return false;
  if (f.keepLikes !== null && item.likes >= f.keepLikes && f.keepLikes > 0) return false;
  const text = item.text.toLowerCase();
  if (f.keywords.length && !f.keywords.some((w) => text.includes(w))) return false;
  if (f.keepKeywords.some((w) => text.includes(w))) return false;
  return true;
}

export function scanXArchive(archive, filters, found) {
  for (const item of archive) if (matchesX(item, filters)) found.push(item);
}

export async function removeX(ctx, { items, onRemoved }) {
  for (const item of items) {
    if (ctx.signal.aborted) throw new StoppedError();
    ctx.progress.current = item.text.slice(0, 60) || item.id;
    try {
      await ctx.client.deleteTweet(item.id, ctx.signal);
      ctx.progress.removed++;
      onRemoved?.(item);
    } catch (error) {
      if (error instanceof StoppedError || error.fatal) throw error;
      if (error.status === 404 || error.message === 'gone') {
        ctx.progress.skipped++;
        onRemoved?.(item); // already gone, so do not offer it again
      }
      else {
        ctx.progress.failed++;
        ctx.log(`Could not delete ${item.id}: ${error.message}`);
      }
    }
    ctx.progress.done++;
    await ctx.client.sleep(ctx.delays.delete, ctx.signal);
  }
}
