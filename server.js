// Local-only web server: serves the UI and runs one cleanup job at a time.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { writeArchive } from './lib/archive.js';
import { readDataPackage } from './lib/datapackage.js';
import { TelegramAccount, normalizeTelegramFilters, removeTelegram, scanTelegram } from './lib/telegram.js';
import { XClient, normalizeXFilters, readXArchive, removeX, scanXArchive } from './lib/x.js';
import { DEFAULT_API, DiscordClient, StoppedError, sleep } from './lib/discord.js';
import { remove, scan, scanPackage } from './lib/engine.js';
import { normalizeFilters } from './lib/filters.js';
import {
  DEFAULT_REDDIT_API,
  RedditClient,
  normalizeRedditFilters,
  removeReddit,
  scanReddit,
  writeRedditArchive,
} from './lib/reddit.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const STATIC = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/reddit.js': ['reddit.js', 'text/javascript'],
  '/panel.js': ['panel.js', 'text/javascript'],
  '/flow.js': ['flow.js', 'text/javascript'],
  '/x.js': ['x.js', 'text/javascript'],
  '/telegram.js': ['telegram.js', 'text/javascript'],
  '/styles.css': ['styles.css', 'text/css'],
};
const SNOWFLAKE = /^\d{1,22}$/;
const MAX_PACKAGE = 4 * 1024 ** 3;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function cleanTargets(raw) {
  if (!Array.isArray(raw) || !raw.length) throw new HttpError(400, 'Select at least one server, channel or DM.');
  return raw.map((target) => {
    const guildId = target.guildId ? String(target.guildId) : null;
    const channelId = target.channelId ? String(target.channelId) : null;
    if (!guildId && !channelId) throw new HttpError(400, 'Invalid selection.');
    for (const id of [guildId, channelId]) {
      if (id && !SNOWFLAKE.test(id)) throw new HttpError(400, 'IDs must be numbers.');
    }
    return { guildId, channelId, name: String(target.name ?? channelId ?? guildId).slice(0, 120) };
  });
}

export function createApp({
  apiBase = DEFAULT_API,
  redditApi = DEFAULT_REDDIT_API,
  sleepFn = sleep,
  archiveDir = path.join(ROOT, 'archive'),
  delays = { search: 1500, history: 700, delete: 1200 },
  demo = false,
  // Supplied by the desktop shell: X requests go through the login window's own session.
  x: xTransport = null,
  // { apiId, apiHash, store: { has, load, save, clear }, factory }
  telegram: telegramConfig = {},
} = {}) {
  const key = randomBytes(24).toString('hex');
  let client = null;
  let user = null;
  let job = null;
  let results = null; // { id, mode, source, items }
  let imported = null; // channels from the data package
  let auto = null; // disappearing mode
  let redditClient = null;
  let redditUser = null;
  let redditResults = null; // { id, items }
  let xClient = null;
  let xUser = null;
  let xArchive = null; // tweets read from the data archive
  let xResults = null;
  let tgAccount = null;
  let tgUser = null;
  let tgLogin = null; // { step: starting | code | password | checking | error, error, resolve }
  let tgDialogs = [];
  let tgResults = null;
  const makeAccount = telegramConfig.factory ?? ((o) => new TelegramAccount(o));
  const tgStore = telegramConfig.store ?? null;

  const requireClient = () => {
    if (!client) throw new HttpError(401, 'Connect your account first.');
    return client;
  };
  const requireIdle = () => {
    if (job?.status === 'running') throw new HttpError(409, 'Something is already running. Stop it first.');
  };

  function startJob(kind, work, jobDelays = delays, owner = client) {
    requireIdle();
    const controller = new AbortController();
    const current = {
      id: randomUUID(),
      kind,
      status: 'running',
      message: '',
      log: [],
      progress: { total: 0, done: 0, found: 0, scanned: 0, removed: 0, failed: 0, skipped: 0, current: '' },
      controller,
    };
    job = current;
    const log = (line) => {
      current.log.push({ time: Date.now(), line });
      if (current.log.length > 200) current.log.shift();
    };
    const activeClient = owner;
    if (activeClient) {
      activeClient.onWait = (line) => {
        current.message = line;
        log(line);
      };
    }
    const ctx = { client: activeClient, signal: controller.signal, delays: jobDelays, log, progress: current.progress };
    current.finished = (async () => {
      try {
        await work(ctx);
        current.status = 'done';
        current.message = '';
      } catch (error) {
        if (error instanceof StoppedError || controller.signal.aborted) {
          current.status = 'stopped';
          current.message = 'Stopped.';
        } else {
          current.status = 'error';
          current.message = error.message;
          log(error.message);
          if (error.status === 401) auto = null;
        }
      }
    })();
    return current;
  }

  const publicJob = () => {
    if (!job) return null;
    const { controller, finished, ...rest } = job;
    const prefix = job.kind.includes('-') ? job.kind.split('-')[0] : null;
    const shown = { reddit: redditResults, x: xResults, telegram: tgResults }[prefix] ?? results;
    return { ...rest, resultId: shown?.id ?? null, resultCount: shown?.items.length ?? 0 };
  };

  const publicState = () => ({
    demo,
    user,
    reddit: redditUser,
    x: { user: xUser, available: !!xTransport, archive: xArchive?.length ?? null },
    telegram: {
      user: tgUser,
      login: tgLogin && { step: tgLogin.step, error: tgLogin.error ?? '' },
      saved: !!tgStore?.has(),
      builtIn: !!(telegramConfig.apiId && telegramConfig.apiHash),
      dialogs: tgUser ? tgDialogs : [],
    },
    job: publicJob(),
    auto: auto && {
      keepDays: auto.keepDays,
      targets: auto.targets.map((t) => t.name),
      nextRun: auto.nextRun,
      lastRun: auto.lastRun,
      total: auto.total,
    },
    package:
      imported?.map((c) => ({ id: c.id, name: c.name, dm: c.dm, count: c.messages.length })) ?? null,
  });

  function runAuto() {
    if (!auto || !client || job?.status === 'running' || Date.now() < auto.nextRun) return;
    const rule = auto;
    rule.nextRun = Date.now() + 86_400_000;
    rule.lastRun = Date.now();
    results = null;
    startJob('auto', async (ctx) => {
      const filters = normalizeFilters({ olderThanDays: rule.keepDays, skipPinned: rule.skipPinned });
      const found = [];
      await scan(ctx, { mode: 'messages', userId: user.id, targets: rule.targets, filters, found });
      Object.assign(ctx.progress, { done: 0 });
      await remove(ctx, { mode: 'messages', items: found, onRemoved: () => rule.total++ });
    });
  }
  const timer = setInterval(runAuto, 60_000);
  timer.unref();

  const pageOf = (store, url) => {
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
    return {
      id: store?.id ?? null,
      total: store?.items.length ?? 0,
      items: store?.items.slice(offset, offset + limit) ?? [],
    };
  };

  /** The same safety checks for every platform's delete: what was confirmed is what gets deleted. */
  function prepareDelete(store, body) {
    requireIdle();
    if (!store || body.resultId !== store.id) throw new HttpError(409, 'The preview changed. Run it again.');
    const excluded = new Set(Array.isArray(body.excluded) ? body.excluded : []);
    const items = store.items.filter((item) => !excluded.has(item.key));
    if (!items.length) throw new HttpError(400, 'Nothing selected.');
    if (body.expected !== items.length) throw new HttpError(409, 'The selection changed. Check it and confirm again.');
    const seconds = Number(body.delaySeconds);
    const jobDelays = Number.isFinite(seconds)
      ? { ...delays, delete: Math.min(60, Math.max(0.5, seconds)) * (delays.delete / 1.2) }
      : delays;
    return { items, batch: store, jobDelays };
  }

  /** Waits until the login reaches a step the user has to act on (or finishes). */
  async function settleLogin(attempt) {
    for (let i = 0; i < 400; i++) {
      if (tgLogin !== attempt || ['code', 'password', 'error'].includes(attempt.step)) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  const routes = {
    'GET /api/state': () => publicState(),

    'POST /api/connect': async (body) => {
      requireIdle();
      if (/^\s*bot\s/i.test(body.token ?? '')) throw new HttpError(400, 'Use your own account token, not a bot token.');
      const next = new DiscordClient(body.token, { apiBase, sleepFn });
      const me = await next.request('GET', '/users/@me');
      client = next;
      user = { id: me.id, name: me.global_name || me.username, username: me.username, avatar: me.avatar };
      results = null;
      auto = null;
      job = null;
      return publicState();
    },

    'POST /api/reddit/connect': async (body) => {
      requireIdle();
      let next;
      try {
        next = new RedditClient(body.token, { apiBase: redditApi, sleepFn });
      } catch (error) {
        throw new HttpError(400, error.message);
      }
      const me = await next.request('GET', '/api/v1/me');
      if (!me?.name) throw new HttpError(502, 'Reddit did not say who you are.');
      redditClient = next;
      redditUser = { name: me.name };
      redditResults = null;
      job = null;
      return publicState();
    },

    'POST /api/reddit/disconnect': async () => {
      if (job?.kind?.startsWith('reddit')) {
        job.controller.abort();
        await job.finished;
        job = null;
      }
      redditClient = redditUser = redditResults = null;
      return publicState();
    },

    'POST /api/reddit/scan': (body) => {
      if (!redditClient) throw new HttpError(401, 'Connect your Reddit account first.');
      requireIdle();
      let filters;
      try {
        filters = normalizeRedditFilters(body.filters);
      } catch (error) {
        throw new HttpError(400, error.message);
      }
      const found = [];
      redditResults = { id: randomUUID(), items: found };
      startJob(
        'reddit-scan',
        (ctx) => scanReddit(ctx, { user: redditUser.name, filters, found }),
        delays,
        redditClient,
      );
      return publicState();
    },

    'GET /api/reddit/results': (_body, url) => {
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
      return {
        id: redditResults?.id ?? null,
        total: redditResults?.items.length ?? 0,
        items: redditResults?.items.slice(offset, offset + limit) ?? [],
      };
    },

    'POST /api/reddit/delete': (body) => {
      if (!redditClient) throw new HttpError(401, 'Connect your Reddit account first.');
      requireIdle();
      if (!redditResults || body.resultId !== redditResults.id) throw new HttpError(409, 'The preview changed. Run it again.');
      const excluded = new Set(Array.isArray(body.excluded) ? body.excluded : []);
      const batch = redditResults;
      const items = batch.items.filter((item) => !excluded.has(item.key));
      if (!items.length) throw new HttpError(400, 'Nothing selected.');
      if (body.expected !== items.length) throw new HttpError(409, 'The selection changed. Check it and confirm again.');
      const overwrite = String(body.overwrite ?? '').trim().slice(0, 2000);
      const seconds = Number(body.delaySeconds);
      const jobDelays = Number.isFinite(seconds)
        ? { ...delays, delete: Math.min(60, Math.max(0.5, seconds)) * (delays.delete / 1.2) }
        : delays;
      startJob(
        'reddit-delete',
        async (ctx) => {
          ctx.progress.total = items.length;
          if (body.archive) {
            ctx.progress.current = 'Saving archive';
            await writeRedditArchive(archiveDir, items, ctx.log);
          }
          const gone = new Set();
          try {
            await removeReddit(ctx, { items, overwrite, onRemoved: (item) => gone.add(item.key) });
          } finally {
            batch.items = batch.items.filter((item) => !gone.has(item.key));
          }
        },
        jobDelays,
        redditClient,
      );
      return publicState();
    },

    // ---------- X ----------
    'POST /api/x/connect': async () => {
      requireIdle();
      if (!xTransport) throw new HttpError(400, 'X sign-in needs the Callback desktop app.');
      const next = new XClient({ ...xTransport, sleepFn });
      const me = await next.me();
      xClient = next;
      xUser = me;
      xResults = null;
      job = null;
      return publicState();
    },

    // Demo only: a pretend archive, so the test build can be tried without a real X export.
    'POST /api/x/sample': () => {
      if (!demo) throw new HttpError(404, 'Not found');
      if (!xClient) throw new HttpError(401, 'Connect your X account first.');
      requireIdle();
      const now = Date.now();
      const lines = ['good morning everyone', 'hot take: tabs over spaces', 'my crypto is doing great', '@friend lol same', 'RT @someone: big news'];
      xArchive = Array.from({ length: 40 }, (_, i) => {
        const text = lines[i % lines.length];
        const id = String(1900000000000000000n + BigInt(i));
        return {
          key: id,
          id,
          kind: text.startsWith('RT @') ? 'retweet' : text.startsWith('@') ? 'reply' : 'tweet',
          text,
          created: now - (i * 25 + 2) * 86_400_000,
          likes: i % 9 === 0 ? 250 : i % 4,
          permalink: `https://x.com/i/status/${id}`,
        };
      });
      xResults = null;
      return publicState();
    },

    'POST /api/x/disconnect': async () => {
      if (job?.kind?.startsWith('x-')) {
        job.controller.abort();
        await job.finished;
        job = null;
      }
      xClient = xUser = xArchive = xResults = null;
      return publicState();
    },

    'POST /api/x/scan': (body) => {
      if (!xClient) throw new HttpError(401, 'Connect your X account first.');
      requireIdle();
      if (!xArchive) throw new HttpError(400, 'Import your X data archive first.');
      let filters;
      try {
        filters = normalizeXFilters(body.filters);
      } catch (error) {
        throw new HttpError(400, error.message);
      }
      const found = [];
      xResults = { id: randomUUID(), items: found };
      startJob(
        'x-scan',
        async (ctx) => {
          scanXArchive(xArchive, filters, found);
          ctx.progress.scanned = xArchive.length;
          ctx.progress.found = found.length;
        },
        delays,
        xClient,
      );
      return publicState();
    },

    'GET /api/x/results': (_b, url) => pageOf(xResults, url),

    'POST /api/x/delete': (body) => {
      if (!xClient) throw new HttpError(401, 'Connect your X account first.');
      const { items, batch, jobDelays } = prepareDelete(xResults, body);
      startJob(
        'x-delete',
        async (ctx) => {
          ctx.progress.total = items.length;
          const gone = new Set();
          try {
            await removeX(ctx, { items, onRemoved: (item) => gone.add(item.key) });
          } finally {
            batch.items = batch.items.filter((item) => !gone.has(item.key));
            if (xArchive) xArchive = xArchive.filter((t) => !gone.has(t.key));
          }
        },
        jobDelays,
        xClient,
      );
      return publicState();
    },

    // ---------- Telegram ----------
    'POST /api/telegram/login/start': async (body) => {
      requireIdle();
      const apiId = Number(body.apiId || telegramConfig.apiId);
      const apiHash = String(body.apiHash || telegramConfig.apiHash || '');
      const phone = String(body.phone ?? '').replace(/[\s()-]/g, '');
      if (!Number.isInteger(apiId) || apiId <= 0) throw new HttpError(400, 'The API ID is a number from my.telegram.org.');
      if (!/^[a-f0-9]{32}$/i.test(apiHash)) throw new HttpError(400, 'The API hash is 32 letters and numbers from my.telegram.org.');
      if (!/^\+\d{6,15}$/.test(phone)) throw new HttpError(400, 'Enter your phone number with the country code, like +15551234567.');
      if (tgLogin?.account) await tgLogin.account.disconnect().catch(() => {});

      const account = makeAccount({ apiId, apiHash, session: '' });
      const attempt = { step: 'starting', error: '', account, resolve: null };
      tgLogin = attempt;
      const ask = (step) =>
        new Promise((resolve) => {
          attempt.error = attempt.error && attempt.step === 'checking' ? attempt.error : '';
          attempt.step = step;
          attempt.resolve = resolve;
        });
      account
        .login({
          phone,
          askCode: () => ask('code'),
          askPassword: () => ask('password'),
          onError: (message) => (attempt.error = message),
        })
        .then(async () => {
          const me = await account.me();
          if (tgLogin !== attempt) return;
          tgAccount = account;
          tgUser = me;
          tgResults = null;
          job = null;
          tgLogin = null;
          await tgStore?.save({ apiId, apiHash, session: await account.session() });
          tgDialogs = await account.dialogs().catch(() => []);
        })
        .catch((error) => {
          if (tgLogin === attempt) Object.assign(attempt, { step: 'error', error: error.message || 'Login failed.' });
        });
      await settleLogin(attempt);
      return publicState();
    },

    'POST /api/telegram/login/answer': async (body) => {
      const attempt = tgLogin;
      if (!attempt || !['code', 'password'].includes(attempt.step)) throw new HttpError(409, 'Telegram is not waiting for anything.');
      const value = String(body.value ?? '').trim();
      if (!value) throw new HttpError(400, 'Type it in first.');
      const resolve = attempt.resolve;
      attempt.step = 'checking';
      attempt.error = '';
      resolve(value);
      await settleLogin(attempt);
      return publicState();
    },

    'POST /api/telegram/login/cancel': async () => {
      await tgLogin?.account?.disconnect().catch(() => {});
      tgLogin = null;
      return publicState();
    },

    'POST /api/telegram/resume': async () => {
      requireIdle();
      const saved = await tgStore?.load();
      if (!saved) throw new HttpError(400, 'No saved Telegram login.');
      const account = makeAccount(saved);
      try {
        tgUser = await account.me();
      } catch (error) {
        await account.disconnect().catch(() => {});
        await tgStore.clear();
        throw new HttpError(401, error.message);
      }
      tgAccount = account;
      tgResults = null;
      job = null;
      tgDialogs = await account.dialogs().catch(() => []);
      return publicState();
    },

    'POST /api/telegram/disconnect': async () => {
      if (job?.kind?.startsWith('telegram-')) {
        job.controller.abort();
        await job.finished;
        job = null;
      }
      await tgAccount?.disconnect().catch(() => {});
      tgAccount = tgUser = tgResults = null;
      tgDialogs = [];
      return publicState();
    },

    // Ends the session on Telegram's side too, and forgets it on this computer.
    'POST /api/telegram/forget': async () => {
      requireIdle();
      let account = tgAccount;
      if (!account && tgStore?.has()) {
        const saved = await tgStore.load();
        if (saved) account = makeAccount(saved);
      }
      await account?.logOut().catch(() => {});
      await account?.disconnect().catch(() => {});
      await tgStore?.clear();
      tgAccount = tgUser = tgResults = null;
      tgDialogs = [];
      return publicState();
    },

    'POST /api/telegram/scan': (body) => {
      if (!tgAccount) throw new HttpError(401, 'Connect your Telegram account first.');
      requireIdle();
      const ids = new Set((Array.isArray(body.chats) ? body.chats : []).map(String));
      const chosen = tgDialogs.filter((d) => ids.has(d.id));
      if (!chosen.length) throw new HttpError(400, 'Select at least one chat.');
      let filters;
      try {
        filters = normalizeTelegramFilters(body.filters);
      } catch (error) {
        throw new HttpError(400, error.message);
      }
      const found = [];
      tgResults = { id: randomUUID(), items: found };
      startJob(
        'telegram-scan',
        (ctx) => scanTelegram(ctx, { account: tgAccount, dialogs: chosen, filters, found }),
        delays,
        { sleep: sleepFn, onWait: null },
      );
      return publicState();
    },

    'GET /api/telegram/results': (_b, url) => pageOf(tgResults, url),

    'POST /api/telegram/delete': (body) => {
      if (!tgAccount) throw new HttpError(401, 'Connect your Telegram account first.');
      const { items, batch, jobDelays } = prepareDelete(tgResults, body);
      const account = tgAccount;
      startJob(
        'telegram-delete',
        async (ctx) => {
          ctx.progress.total = items.length;
          const gone = new Set();
          try {
            await removeTelegram(ctx, { account, items, onRemoved: (item) => gone.add(item.key) });
          } finally {
            batch.items = batch.items.filter((item) => !gone.has(item.key));
          }
        },
        jobDelays,
        { sleep: sleepFn, onWait: null },
      );
      return publicState();
    },

    'POST /api/disconnect': async () => {
      job?.controller.abort();
      await job?.finished;
      client = user = job = results = imported = auto = null;
      return publicState();
    },

    'GET /api/targets': async () => {
      const api = requireClient();
      const guilds = await api.request('GET', '/users/@me/guilds');
      const dms = await api.request('GET', '/users/@me/channels');
      // Friends list gives "friends since"; optional, so a failure just hides that sort.
      const friendSince = new Map();
      const friends = [];
      try {
        for (const r of await api.request('GET', '/users/@me/relationships')) {
          if (r.type !== 1) continue;
          const id = r.id ?? r.user?.id;
          friendSince.set(id, Date.parse(r.since) || 0);
          friends.push({ id, user: r.user });
        }
      } catch {}
      const cdn = 'https://cdn.discordapp.com';
      const stamp = (id) => (id && SNOWFLAKE.test(String(id)) ? Number((BigInt(id) >> 22n) + 1420070400000n) : 0);
      const haveDm = new Set(dms.filter((c) => c.type === 1).map((c) => c.recipients?.[0]?.id));
      const noDm = friends
        .filter((f) => f.user && !haveDm.has(f.id))
        .map((f) => ({
          id: `friend:${f.id}`,
          userId: f.id,
          name: f.user.global_name || f.user.username || `User ${f.id}`,
          group: false,
          image: f.user.avatar ? `${cdn}/avatars/${f.id}/${f.user.avatar}.png?size=64` : '',
          opened: 0,
          last: 0,
          friendSince: friendSince.get(f.id) ?? 0,
          noChat: true,
        }));
      return {
        guilds: guilds
          .map((g) => ({ id: g.id, name: g.name, image: g.icon ? `${cdn}/icons/${g.id}/${g.icon}.png?size=64` : '' }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        dms: dms
          .sort((a, b) => (BigInt(b.last_message_id ?? 0) > BigInt(a.last_message_id ?? 0) ? 1 : -1))
          .map((c) => {
            const other = c.type === 1 ? c.recipients?.[0] : null;
            return {
              id: c.id,
              name:
                c.name ||
                (c.recipients ?? []).map((r) => r.global_name || r.username).join(', ') ||
                `DM ${c.id}`,
              group: c.type === 3,
              image: other?.avatar
                ? `${cdn}/avatars/${other.id}/${other.avatar}.png?size=64`
                : c.icon
                  ? `${cdn}/channel-icons/${c.id}/${c.icon}.png?size=64`
                  : '',
              opened: stamp(c.id),
              last: stamp(c.last_message_id),
              friendSince: other ? (friendSince.get(other.id) ?? 0) : 0,
            };
          })
          .concat(noDm),
      };
    },

    'GET /api/channels': async (_body, url) => {
      const guildId = url.searchParams.get('guild') ?? '';
      if (!SNOWFLAKE.test(guildId)) throw new HttpError(400, 'Invalid server.');
      const channels = await requireClient().request('GET', `/guilds/${guildId}/channels`);
      return channels
        .filter((c) => [0, 2, 5, 13, 15, 16].includes(c.type))
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
        .map((c) => ({ id: c.id, name: c.name, forum: c.type === 15 || c.type === 16 }));
    },

    // Opens (or finds) the DM with one of your friends, only when you pick them. Never for non-friends.
    'POST /api/dm/open': async (body) => {
      const api = requireClient();
      const userId = String(body.userId ?? '');
      if (!SNOWFLAKE.test(userId)) throw new HttpError(400, 'Invalid user.');
      const relationships = await api.request('GET', '/users/@me/relationships');
      if (!relationships.some((r) => r.type === 1 && (r.id ?? r.user?.id) === userId)) {
        throw new HttpError(400, 'That person is not on your friends list.');
      }
      const channel = await api.request('POST', '/users/@me/channels', { body: { recipient_id: userId } });
      return { id: channel.id };
    },

    // Read-only: a page of one channel's history, for the in-app chat viewer.
    'GET /api/chat': async (_body, url) => {
      const channelId = url.searchParams.get('channel') ?? '';
      const before = url.searchParams.get('before') ?? '';
      if (!SNOWFLAKE.test(channelId) || (before && !SNOWFLAKE.test(before))) throw new HttpError(400, 'Invalid chat.');
      const cdn = 'https://cdn.discordapp.com';
      const raw = await requireClient().request('GET', `/channels/${channelId}/messages`, {
        query: { limit: 50, before },
      });
      const messages = raw.map((m) => ({
        id: m.id,
        mine: m.author?.id === user.id,
        author: {
          id: m.author?.id ?? '',
          name: m.member?.nick || m.author?.global_name || m.author?.username || 'Unknown',
          image: m.author?.avatar ? `${cdn}/avatars/${m.author.id}/${m.author.avatar}.png?size=64` : '',
        },
        time: Date.parse(m.timestamp) || Number((BigInt(m.id) >> 22n) + 1420070400000n),
        edited: !!m.edited_timestamp,
        system: m.type !== 0 && m.type !== 19,
        content: String(m.content ?? ''),
        attachments: (m.attachments ?? []).map((a) => ({
          name: a.filename,
          image: String(a.content_type ?? '').startsWith('image/') && String(a.url).startsWith(`${cdn}/`) ? a.url : '',
        })),
        embeds: (m.embeds ?? []).length,
        reactions: (m.reactions ?? []).map((r) => ({ emoji: r.emoji?.name ?? '', count: r.count ?? 1, me: !!r.me })),
        replyTo: m.referenced_message ? (m.referenced_message.author?.global_name || m.referenced_message.author?.username || '') : '',
      }));
      // Oldest first so the client can just append; `more` says whether older pages exist.
      return { messages: messages.reverse(), more: raw.length >= 50 };
    },

    'POST /api/scan': (body) => {
      requireClient();
      requireIdle();
      const mode = body.mode === 'reactions' ? 'reactions' : 'messages';
      const source = body.source === 'package' ? 'package' : 'live';
      let filters;
      try {
        filters = normalizeFilters(body.filters);
      } catch (error) {
        throw new HttpError(400, error.message);
      }

      let targets;
      if (source === 'package') {
        if (!imported) throw new HttpError(400, 'Import your data package first.');
        if (mode === 'reactions') throw new HttpError(400, 'A data package does not list your reactions.');
        if (!Array.isArray(body.channelIds) || !body.channelIds.length) {
          throw new HttpError(400, 'Select at least one imported channel.');
        }
      } else {
        targets = cleanTargets(body.targets);
      }

      const found = [];
      results = { id: randomUUID(), mode, source, items: found };
      startJob('scan', async (ctx) => {
        if (source === 'package') {
          scanPackage(imported, filters, body.channelIds.map(String), found);
          ctx.progress.found = found.length;
        } else {
          await scan(ctx, { mode, userId: user.id, targets, filters, deep: body.deep === true, found });
        }
      });
      return publicState();
    },

    'GET /api/results': (_body, url) => {
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
      return {
        id: results?.id ?? null,
        mode: results?.mode ?? 'messages',
        total: results?.items.length ?? 0,
        items: results?.items.slice(offset, offset + limit) ?? [],
      };
    },

    'POST /api/delete': (body) => {
      requireClient();
      requireIdle();
      if (!results || body.resultId !== results.id) throw new HttpError(409, 'The preview changed. Run it again.');
      const excluded = new Set(Array.isArray(body.excluded) ? body.excluded : []);
      const batch = results;
      const items = batch.items.filter((item) => !excluded.has(item.key));
      if (!items.length) throw new HttpError(400, 'Nothing selected.');
      // The number the user confirmed must be the number that gets deleted.
      if (body.expected !== items.length) throw new HttpError(409, 'The selection changed. Check it and confirm again.');

      const overwrite = batch.mode === 'messages' ? String(body.overwrite ?? '').trim().slice(0, 2000) : '';
      const seconds = Number(body.delaySeconds);
      const jobDelays = Number.isFinite(seconds)
        ? { ...delays, delete: Math.min(60, Math.max(0.5, seconds)) * (delays.delete / 1.2) }
        : delays;

      startJob(
        'delete',
        async (ctx) => {
          ctx.progress.total = items.length;
          if (body.archive) {
            ctx.progress.current = 'Saving archive';
            await writeArchive(archiveDir, items, {
              attachments: body.archiveFiles === true,
              signal: ctx.signal,
              log: ctx.log,
            });
          }
          const gone = new Set();
          try {
            await remove(ctx, {
              mode: batch.mode,
              items,
              overwrite,
              onRemoved: (item) => gone.add(item.key),
            });
          } finally {
            batch.items = batch.items.filter((item) => !gone.has(item.key));
          }
        },
        jobDelays,
      );
      return publicState();
    },

    'POST /api/stop': async () => {
      job?.controller.abort();
      await job?.finished;
      return publicState();
    },

    'POST /api/auto': (body) => {
      requireClient();
      requireIdle();
      const targets = cleanTargets(body.targets);
      const keepDays = Number(body.keepDays);
      if (!Number.isInteger(keepDays) || keepDays < 1) throw new HttpError(400, 'Keep at least 1 day.');
      auto = { targets, keepDays, skipPinned: body.skipPinned !== false, nextRun: 0, lastRun: null, total: 0 };
      runAuto();
      return publicState();
    },

    'POST /api/auto/off': async () => {
      auto = null;
      if (job?.kind === 'auto') {
        job.controller.abort();
        await job.finished;
      }
      return publicState();
    },
  };

  async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 20 * 1024 * 1024) throw new HttpError(413, 'Request too large.');
      chunks.push(chunk);
    }
    if (!size) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? {};
    } catch {
      throw new HttpError(400, 'Invalid request.');
    }
  }

  async function importPackage(req) {
    requireClient();
    requireIdle();
    const file = path.join(tmpdir(), `callback-${randomUUID()}.zip`);
    let size = 0;
    const limit = new Transform({
      transform(chunk, _enc, done) {
        size += chunk.length;
        done(size > MAX_PACKAGE ? new HttpError(413, 'That file is too large.') : null, chunk);
      },
    });
    try {
      await pipeline(req, limit, createWriteStream(file));
      imported = await readDataPackage(file);
    } catch (error) {
      throw error instanceof HttpError ? error : new HttpError(400, error.message);
    } finally {
      await rm(file, { force: true });
    }
    return publicState();
  }

  async function importXArchive(req) {
    if (!xClient) throw new HttpError(401, 'Connect your X account first.');
    requireIdle();
    const file = path.join(tmpdir(), `callback-${randomUUID()}.zip`);
    let size = 0;
    const limit = new Transform({
      transform(chunk, _enc, done) {
        size += chunk.length;
        done(size > MAX_PACKAGE ? new HttpError(413, 'That file is too large.') : null, chunk);
      },
    });
    try {
      await pipeline(req, limit, createWriteStream(file));
      xArchive = await readXArchive(file);
      xResults = null;
    } catch (error) {
      throw error instanceof HttpError ? error : new HttpError(400, error.message);
    } finally {
      await rm(file, { force: true });
    }
    return publicState();
  }

  const server = http.createServer(async (req, res) => {
    const headers = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' https://cdn.discordapp.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    };
    const send = (status, type, body) => {
      res.writeHead(status, { ...headers, 'Content-Type': `${type}; charset=utf-8` });
      res.end(body);
    };

    try {
      // Only answer to our own loopback name, which blocks DNS rebinding.
      const { port } = server.address();
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) {
        throw new HttpError(403, 'Forbidden');
      }
      const url = new URL(req.url, `http://127.0.0.1:${port}`);

      if (req.method === 'GET' && Object.hasOwn(STATIC, url.pathname)) {
        const [file, type] = STATIC[url.pathname];
        let content = await readFile(path.join(ROOT, 'public', file), 'utf8');
        if (file === 'index.html') content = content.replace('__SESSION_KEY__', key);
        return send(200, type, content);
      }

      if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'Not found');
      // Other websites cannot read the key, so they cannot drive this API.
      if (req.headers['x-callback-key'] !== key) throw new HttpError(403, 'Reload the page.');

      const name = `${req.method} ${url.pathname}`;
      let result;
      if (name === 'POST /api/package') result = await importPackage(req);
      else if (name === 'POST /api/x/archive') result = await importXArchive(req);
      else if (Object.hasOwn(routes, name)) {
        const body = req.method === 'POST' ? await readJson(req) : {};
        result = await routes[name](body, url);
      } else throw new HttpError(404, 'Not found');

      send(200, 'application/json', JSON.stringify(result));
    } catch (error) {
      // A Discord 401 is passed through; other upstream failures become 502.
      const status =
        error instanceof HttpError ? error.status : ['DiscordError', 'RedditError', 'XError', 'TelegramError'].includes(error.name) ? (error.status === 401 ? 401 : 502) : 500;
      send(status, 'application/json', JSON.stringify({ error: error.message }));
    }
  });

  server.on('close', () => {
    clearInterval(timer);
    job?.controller.abort();
  });

  return server;
}

export function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

function openBrowser(url) {
  const [command, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  spawn(command, args, { stdio: 'ignore', detached: true })
    .on('error', () => {})
    .unref();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createApp();
  const url = await listen(server, 4747).catch(() => listen(server, 0));
  console.log(`Callback is running at ${url}\nClose this window to stop it.`);
  if (!process.argv.includes('--no-open')) openBrowser(url);
}
