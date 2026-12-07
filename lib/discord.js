// Minimal Discord REST client: rate limits, retries, and hard stops.
export const DEFAULT_API = 'https://discord.com/api/v9';

export class StoppedError extends Error {
  constructor() {
    super('Stopped');
    this.name = 'StoppedError';
  }
}

export class DiscordError extends Error {
  constructor(message, { status = 0, code = 0, fatal = false } = {}) {
    super(message);
    this.name = 'DiscordError';
    this.status = status;
    this.code = code;
    this.fatal = fatal; // fatal = abort the whole job, do not move on to the next item
  }
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new StoppedError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new StoppedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function cleanToken(raw) {
  const token = String(raw ?? '').trim().replace(/^["']+|["']+$/g, '');
  // Validate before it reaches a header: fetch() echoes bad header values in errors.
  if (!/^[A-Za-z0-9._-]+$/.test(token)) {
    throw new DiscordError('That does not look like a Discord token.', { status: 400 });
  }
  return token;
}

export class DiscordClient {
  #token;

  constructor(token, { apiBase = DEFAULT_API, sleepFn = sleep } = {}) {
    this.#token = cleanToken(token);
    this.apiBase = apiBase;
    this.sleep = sleepFn;
    this.onWait = null;
  }

  async request(method, path, { query, body, signal } = {}) {
    const url = new URL(this.apiBase + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.append(key, value);
    }

    let limited = 0;
    let failures = 0;
    let indexing = 0;

    while (true) {
      if (signal?.aborted) throw new StoppedError();

      let res;
      let data = null;
      try {
        res = await fetch(url, {
          method,
          headers: {
            Authorization: this.#token,
            'User-Agent': 'Callback/1.0',
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        });
        const text = await res.text();
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = null;
          }
        }
      } catch {
        if (++failures > 4) throw new DiscordError('Could not reach Discord.', { fatal: true });
        await this.sleep(1000 * 2 ** failures, signal);
        continue;
      }

      // Search index still being built.
      if (res.status === 202) {
        if (++indexing > 30) throw new DiscordError('Discord is still indexing, try again later.', { status: 202 });
        await this.#wait(Math.max(Number(data?.retry_after) || 5, 2), 'Discord is indexing messages', signal);
        continue;
      }

      if (res.status === 429) {
        const seconds = Number(data?.retry_after ?? res.headers.get('retry-after')) || 5;
        if (++limited > 12 || seconds > 600) {
          throw new DiscordError('Discord keeps rate limiting this account. Stopped to be safe.', {
            status: 429,
            fatal: true,
          });
        }
        await this.#wait(seconds + 0.5, 'Rate limited', signal);
        continue;
      }

      if (res.status >= 500) {
        if (++failures > 4) throw new DiscordError(`Discord server error (${res.status}).`, { status: res.status });
        await this.sleep(1000 * 2 ** failures, signal);
        continue;
      }

      if (res.status === 401) {
        throw new DiscordError('Discord rejected the token. Reconnect with a fresh one.', {
          status: 401,
          fatal: true,
        });
      }

      // A captcha or verification demand means Discord wants a human. Never retry past it.
      if (data?.captcha_key || data?.code === 40002) {
        throw new DiscordError('Discord is asking you to verify your account. Do that in Discord itself.', {
          status: res.status,
          code: data?.code ?? 0,
          fatal: true,
        });
      }

      if (!res.ok) {
        throw new DiscordError(data?.message ?? `Request failed (${res.status}).`, {
          status: res.status,
          code: data?.code ?? 0,
        });
      }

      // Bucket exhausted: pause now instead of running into the 429.
      if (res.headers.get('x-ratelimit-remaining') === '0') {
        const reset = Number(res.headers.get('x-ratelimit-reset-after')) || 0;
        if (reset > 0) await this.sleep(Math.min(reset, 60) * 1000, signal).catch(() => {});
      }

      return data;
    }
  }

  async #wait(seconds, reason, signal) {
    this.onWait?.(`${reason}, waiting ${Math.ceil(seconds)}s`);
    await this.sleep(seconds * 1000, signal);
  }
}
