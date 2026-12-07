import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';

import { matches, normalizeFilters, snowflakeFromMs } from '../lib/filters.js';
import { createApp, listen } from '../server.js';
import { ME, createMock } from './mock-discord.js';
import { createFakeTelegram } from './mock-telegram.js';

const cleanup = [];
after(async () => {
  for (const task of cleanup) await task();
});

const quickSleep = (_ms, signal) =>
  new Promise((resolve, reject) => setImmediate(() => (signal?.aborted ? reject(new Error('stopped')) : resolve())));

async function setup(options = {}) {
  const mock = createMock();
  const apiBase = await listen(mock.server, 0);
  const archiveDir = await mkdtemp(path.join(tmpdir(), 'callback-test-'));
  const app = createApp({
    apiBase,
    redditApi: `${apiBase}/reddit`,
    x: {
      base: `${apiBase}/x`,
      fetch: (u, i) => fetch(u, i),
      getCsrf: async () => 'csrf-demo',
    },
    archiveDir, sleepFn: quickSleep, ...options });
  const url = await listen(app, 0);
  cleanup.push(async () => {
    app.closeAllConnections();
    mock.server.closeAllConnections();
    app.close();
    mock.server.close();
    await rm(archiveDir, { recursive: true, force: true });
  });
  const html = await (await fetch(url)).text();
  const key = /name="session-key" content="([0-9a-f]+)"/.exec(html)[1];

  const call = async (route, body) => {
    const res = await fetch(`${url}/api/${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'X-Callback-Key': key },
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    return { status: res.status, ...(await res.json().then((data) => ({ data }))) };
  };
  const finished = async () => {
    while (true) {
      const { data } = await call('state');
      if (data.job?.status !== 'running') return data;
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const preview = async (body) => {
    const started = await call('scan', body);
    assert.equal(started.status, 200, started.data.error);
    const state = await finished();
    assert.equal(state.job.status, 'done', state.job.message);
    return (await call('results?limit=500')).data;
  };
  const destroy = async (results, extra = {}) => {
    const started = await call('delete', { resultId: results.id, expected: results.total, ...extra });
    assert.equal(started.status, 200, started.data.error);
    return finished();
  };

  assert.equal((await call('connect', { token: 'demo-token' })).status, 200);
  return { mock, url, key, call, preview, destroy, finished, archiveDir };
}

const mine = (mock, channelId) => mock.state.messages.filter((m) => m.channel_id === channelId && m.author.id === ME);

describe('filters', () => {
  const at = (days, content, extra = {}) => ({ id: snowflakeFromMs(Date.now() - days * 86_400_000), content, ...extra });

  it('matches whole words, including non-English ones', () => {
    const filters = normalizeFilters({ keywords: ['cat', 'über'] });
    assert.ok(matches(at(1, 'my cat!'), filters));
    assert.ok(matches(at(1, 'Über alles'), filters));
    assert.ok(!matches(at(1, 'concatenate'), filters));
    assert.ok(matches(at(1, 'concatenate'), normalizeFilters({ keywords: ['cat'], wholeWord: false })));
  });

  it('applies keep words, pins, age and types', () => {
    assert.ok(!matches(at(1, 'keep this'), normalizeFilters({ keepKeywords: ['keep'] })));
    assert.ok(!matches(at(1, 'x', { pinned: true }), normalizeFilters()));
    assert.ok(!matches(at(5, 'x'), normalizeFilters({ olderThanDays: 10 })));
    assert.ok(matches(at(20, 'x'), normalizeFilters({ olderThanDays: 10 })));
    const links = normalizeFilters({ types: ['link'] });
    assert.ok(matches(at(1, 'see https://a.test'), links));
    assert.ok(!matches(at(1, 'plain'), links));
  });

  it('rejects input that would silently widen a deletion', () => {
    assert.throws(() => normalizeFilters({ after: 'yesterday' }));
    assert.throws(() => normalizeFilters({ olderThanDays: 'abc' }));
    assert.throws(() => normalizeFilters({ after: '2025-02-01', before: '2025-01-01' }));
  });
});

describe('app', () => {
  it('lists avatars, friends without a DM, and only opens a DM for a real friend', async () => {
    const { call } = await setup();
    const { data } = await call('targets');
    const sarah = data.dms.find((d) => d.name === 'sarah_gaming');
    assert.match(sarah.image, /avatars\/4242\/abc123\.png/);
    assert.ok(sarah.friendSince > 0 && sarah.opened > 0);
    const lonely = data.dms.find((d) => d.userId === '4343');
    assert.equal(lonely.noChat, true);
    assert.equal(data.dms.filter((d) => d.userId === '4242').length, 0);

    assert.equal((await call('dm/open', { userId: '4343' })).data.id, '400000000000000099');
    assert.equal((await call('dm/open', { userId: '999' })).status, 400); // not a friend
  });

  it('previews and deletes only your own deletable messages, across search pages', async () => {
    const { mock, preview, destroy, archiveDir } = await setup();
    const { general, guildId } = mock.ids;
    const results = await preview({ targets: [{ guildId, name: 'Gaming' }], filters: {} });
    assert.equal(results.total, 61); // 60 in #general + 1 in #memes; pinned and system skipped

    mock.state.rateLimitNext = 2;
    const state = await destroy(results, { archive: true });
    assert.equal(state.job.status, 'done', state.job.message);
    assert.equal(state.job.progress.removed, 61);
    assert.equal(mine(mock, general).length, 2); // pinned + system
    assert.equal(mock.state.messages.filter((m) => m.author.id !== ME).length, 13);

    const [folder] = await readdir(archiveDir);
    const saved = JSON.parse(await readFile(path.join(archiveDir, folder, 'messages.json'), 'utf8'));
    assert.equal(saved.length, 61);
  });

  it('keeps excluded messages and refuses a mismatched confirmation', async () => {
    const { mock, preview, call, destroy } = await setup();
    const results = await preview({ targets: [{ channelId: mock.ids.dm, name: 'sarah' }], filters: {} });
    assert.equal(results.total, 8);

    const keep = results.items[0].key;
    const wrong = await call('delete', { resultId: results.id, expected: 8, excluded: [keep] });
    assert.equal(wrong.status, 409);

    await destroy({ id: results.id, total: 7 }, { excluded: [keep] });
    assert.equal(mine(mock, mock.ids.dm).length, 1);
  });

  it('overwrites before deleting and reopens archived threads', async () => {
    const { mock, preview, destroy } = await setup();
    const results = await preview({ targets: [{ channelId: mock.ids.dm, name: 'sarah' }], filters: {} });
    mock.state.archived.add(mock.ids.dm);
    mock.state.requests.length = 0;
    const state = await destroy(results, { overwrite: '.' });
    assert.equal(state.job.progress.removed, 8);
    assert.equal(mock.state.requests.filter((r) => r === `PATCH /channels/${mock.ids.dm}`).length, 1);
    assert.ok(mock.state.requests.filter((r) => /^PATCH .*\/messages\//.test(r)).length >= 8);
  });

  it('removes only your own reactions', async () => {
    const { mock, preview, destroy } = await setup();
    const results = await preview({ mode: 'reactions', targets: [{ guildId: mock.ids.guildId, name: 'Gaming' }] });
    assert.equal(results.total, 2);
    const state = await destroy(results);
    assert.equal(state.job.progress.removed, 2);
    assert.ok(mock.state.messages.every((m) => (m.reactions ?? []).every((r) => !r.me)));
  });

  it('disappearing mode keeps the recent messages', async () => {
    const { mock, call, finished } = await setup();
    const started = await call('auto', { targets: [{ channelId: mock.ids.dm, name: 'sarah' }], keepDays: 100 });
    assert.equal(started.status, 200);
    const state = await finished();
    assert.equal(state.auto.total, 4);
    assert.equal(mine(mock, mock.ids.dm).length, 4);
  });

  it('stops the whole job when the token stops working', async () => {
    const { mock, preview, destroy } = await setup();
    const results = await preview({ targets: [{ channelId: mock.ids.dm, name: 'sarah' }] });
    mock.server.removeAllListeners('request');
    mock.server.on('request', (_req, res) => res.writeHead(401).end('{}'));
    const state = await destroy(results);
    assert.equal(state.job.status, 'error');
    assert.equal(state.job.progress.removed, 0);
  });

  it('blocks requests without the session key or with a foreign host name', async () => {
    const { url, key } = await setup();
    assert.equal((await fetch(`${url}/api/state`)).status, 403);
    const status = await new Promise((resolve) => {
      http.get(`${url}/api/state`, { headers: { Host: 'evil.example', 'X-Callback-Key': key } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
    });
    assert.equal(status, 403);
  });

  it('imports a data package without rounding message IDs', async () => {
    const { call, preview } = await setup();
    const id = '1234567890123456789';
    const channel = '400000000000000009';
    const zip = makeZip({
      [`Messages/c${channel}/channel.json`]: JSON.stringify({ id: channel, type: 'DM' }),
      [`Messages/c${channel}/messages.json`]: `[{"ID": ${id}, "Contents": "hello \\"ID\\": 5", "Attachments": ""}]`,
      'Messages/c400000000000000010/channel.json': JSON.stringify({ id: '400000000000000010', name: 'old', guild: { name: 'Left' } }),
      'Messages/c400000000000000010/messages.csv': `ID,Timestamp,Contents,Attachments\n${id},x,"two\nlines, ""quoted""",\n`,
    });
    const imported = await call('package', zip);
    assert.equal(imported.status, 200, imported.data.error);
    assert.equal(imported.data.package.length, 2);
    const results = await preview({ source: 'package', channelIds: [channel, '400000000000000010'] });
    assert.deepEqual(results.items.map((i) => i.id), [id, id]);
    assert.ok(results.items.some((i) => i.content === 'two\nlines, "quoted"'));
  });
});

function makeZip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text);
    const data = deflateRawSync(raw);
    const file = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(file.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc32(raw), 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(file.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, file, data);
    central.push(entry, file);
    offset += 30 + file.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

describe('reddit', () => {
  const scan = async (call, finished, filters = {}) => {
    const started = await call('reddit/scan', { filters });
    assert.equal(started.status, 200, started.data.error);
    const state = await finished();
    assert.equal(state.job.status, 'done', state.job.message);
    return (await call('reddit/results?limit=500')).data;
  };

  it('rejects a bad token and connects with a good one', async () => {
    const { call } = await setup();
    assert.equal((await call('reddit/connect', { token: 'not a token!' })).status, 400);
    assert.equal((await call('reddit/connect', { token: 'wrong-token-value' })).status, 401);
    const ok = await call('reddit/connect', { token: 'demo-token' });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.reddit.name, 'demo_user');
  });

  it('previews across listing pages, filters, then deletes only the selection', async () => {
    const { mock, call, finished, archiveDir } = await setup();
    await call('reddit/connect', { token: 'demo-token' });

    const all = await scan(call, finished);
    assert.equal(all.total, 136); // 130 comments + 6 posts

    const old = await scan(call, finished, { posts: false, olderThanDays: 300, keywords: ['crypto'] });
    assert.ok(old.total > 0 && old.items.every((i) => i.kind === 'comment' && /crypto/.test(i.text)));
    const gaming = await scan(call, finished, { comments: false, subreddits: ['r/Gaming'] });
    assert.equal(gaming.total, 6);

    const results = await scan(call, finished, { posts: false, keywords: ['crypto'] });
    const keep = results.items[0].key;
    const started = await call('reddit/delete', {
      resultId: results.id,
      expected: results.total - 1,
      excluded: [keep],
      archive: true,
      overwrite: '.',
    });
    assert.equal(started.status, 200, started.data.error);
    const state = await finished();
    assert.equal(state.job.status, 'done', state.job.message);
    assert.equal(state.job.progress.removed, results.total - 1);
    assert.ok(mock.state.reddit.comments.some((c) => c.name === keep));
    assert.equal(mock.state.reddit.comments.filter((c) => /crypto/.test(c.body)).length, 1);
    assert.equal(mock.state.reddit.edited.length, results.total - 1);
    assert.equal((await readdir(archiveDir)).some((n) => n.startsWith('reddit-')), true);
  });

  it('refuses a stale or mismatched confirmation', async () => {
    const { call, finished } = await setup();
    await call('reddit/connect', { token: 'demo-token' });
    const results = await scan(call, finished);
    const wrong = await call('reddit/delete', { resultId: results.id, expected: 5 });
    assert.equal(wrong.status, 409);
    const stale = await call('reddit/delete', { resultId: 'nope', expected: results.total });
    assert.equal(stale.status, 409);
  });
});

describe('x', () => {
  const tweet = (id, daysAgo, text, extra = {}) => ({
    tweet: {
      id_str: String(id),
      full_text: text,
      favorite_count: '0',
      created_at: new Date(Date.now() - daysAgo * 86_400_000).toUTCString().replace(/^(\w{3}), (\d\d) (\w{3}) (\d{4}) ([\d:]+) GMT$/, '$1 $3 $2 $5 +0000 $4'),
      ...extra,
    },
  });
  const archive = () =>
    makeZip({
      'data/tweets.js': `window.YTD.tweets.part0 = ${JSON.stringify([
        tweet('1900000000000000001', 400, 'old crypto take', { favorite_count: '3' }),
        tweet('1900000000000000002', 300, 'popular post', { favorite_count: '500' }),
        tweet('1900000000000000003', 10, 'recent one'),
        tweet('1900000000000000004', 500, 'RT @someone: hi'),
        tweet('1900000000000000005', 200, '@friend lol', { in_reply_to_status_id_str: '1' }),
      ])}`,
    });
  const scan = async (call, finished, filters = {}) => {
    const started = await call('x/scan', { filters });
    assert.equal(started.status, 200, started.data.error);
    const state = await finished();
    assert.equal(state.job.status, 'done', state.job.message);
    return (await call('x/results?limit=500')).data;
  };

  it('needs the archive before it can preview, and keeps tweet IDs exact', async () => {
    const { call, finished } = await setup();
    const connected = await call('x/connect', {});
    assert.equal(connected.status, 200, connected.data.error);
    assert.equal(connected.data.x.user.name, 'demo_x');
    assert.equal((await call('x/scan', {})).status, 400);
    assert.equal((await call('x/archive', makeZip({ 'readme.txt': 'nope' }))).status, 400);
    const imported = await call('x/archive', archive());
    assert.equal(imported.status, 200, imported.data.error);
    assert.equal(imported.data.x.archive, 5);
    const all = await scan(call, finished);
    assert.equal(all.total, 5);
    assert.ok(all.items.some((i) => i.id === '1900000000000000001'));
  });

  it('filters, deletes through X, and reports tweets that are already gone', async () => {
    const { mock, call, finished } = await setup();
    await call('x/connect', {});
    await call('x/archive', archive());

    const old = await scan(call, finished, { olderThanDays: 100, keepLikes: 100, retweets: false });
    assert.deepEqual(old.items.map((i) => i.id).sort(), ['1900000000000000001', '1900000000000000005']);

    mock.state.x.gone.add('1900000000000000005');
    mock.state.x.rateLimitNext = 1;
    const started = await call('x/delete', { resultId: old.id, expected: old.total });
    assert.equal(started.status, 200, started.data.error);
    const state = await finished();
    assert.equal(state.job.status, 'done', state.job.message);
    assert.equal(state.job.progress.removed, 1);
    assert.equal(state.job.progress.skipped, 1);
    assert.deepEqual(mock.state.x.deleted, ['1900000000000000001']);
    const left = await scan(call, finished);
    assert.equal(left.total, 3); // the deleted one is no longer offered again
  });

  it('refuses a mismatched confirmation', async () => {
    const { call, finished } = await setup();
    await call('x/connect', {});
    await call('x/archive', archive());
    const results = await scan(call, finished);
    assert.equal((await call('x/delete', { resultId: results.id, expected: 1 })).status, 409);
  });
});

describe('telegram', () => {
  const login = async (call, phone = '+15551234567') => {
    const started = await call('telegram/login/start', { apiId: 12345, apiHash: 'a'.repeat(32), phone });
    assert.equal(started.status, 200, started.data.error);
    return started.data;
  };
  const setupTg = async (extra = {}) => {
    const tg = createFakeTelegram();
    const saved = [];
    const store = {
      value: null,
      has() {
        return !!this.value;
      },
      async load() {
        return this.value;
      },
      async save(v) {
        this.value = v;
        saved.push(v);
      },
      async clear() {
        this.value = null;
      },
    };
    const ctx = await setup({ telegram: { factory: tg.factory, store }, ...extra });
    return { ...ctx, tg, store };
  };
  const scan = async (call, finished, body) => {
    const started = await call('telegram/scan', body);
    assert.equal(started.status, 200, started.data.error);
    const state = await finished();
    assert.equal(state.job.status, 'done', state.job.message);
    return (await call('telegram/results?limit=500')).data;
  };

  it('checks the details before contacting Telegram', async () => {
    const { call } = await setupTg();
    for (const bad of [{ apiId: 'x', apiHash: 'a'.repeat(32), phone: '+15551234567' }, { apiId: 1, apiHash: 'nope', phone: '+15551234567' }, { apiId: 1, apiHash: 'a'.repeat(32), phone: '5551234' }]) {
      assert.equal((await call('telegram/login/start', bad)).status, 400);
    }
  });

  it('logs in with a code (retrying a wrong one), two-step password, and remembers the session', async () => {
    const { call, tg, store } = await setupTg();
    tg.state.needsPassword = true;
    let state = (await login(call)).telegram;
    assert.equal(state.login.step, 'code');

    state = (await call('telegram/login/answer', { value: '00000' })).data.telegram;
    assert.equal(state.login.step, 'code');
    assert.match(state.login.error, /not right/);

    state = (await call('telegram/login/answer', { value: '12345' })).data.telegram;
    assert.equal(state.login.step, 'password');
    state = (await call('telegram/login/answer', { value: 'hunter2' })).data.telegram;
    for (let i = 0; i < 100 && !state.user; i++) {
      await new Promise((r) => setTimeout(r, 20));
      state = (await call('state')).data.telegram;
    }
    assert.equal(state.user.name, 'Demo Telegram');
    assert.equal(state.dialogs.length, 2);
    assert.equal(state.saved, true);
    assert.equal(store.value.session, 'session-string');
  });

  it('previews and deletes only your messages in the chosen chats, in batches', async () => {
    const { call, finished, tg } = await setupTg();
    await login(call);
    await call('telegram/login/answer', { value: '12345' });
    for (let i = 0; i < 100 && !(await call('state')).data.telegram.user; i++) await new Promise((r) => setTimeout(r, 20));

    assert.equal((await call('telegram/scan', { chats: [] })).status, 400);
    const results = await scan(call, finished, { chats: ['-1001'], filters: { keywords: ['crypto'] } });
    assert.equal(results.total, 13);
    const keep = results.items[0].key;
    const started = await call('telegram/delete', { resultId: results.id, expected: results.total - 1, excluded: [keep] });
    assert.equal(started.status, 200, started.data.error);
    const state = await finished();
    assert.equal(state.job.status, 'done', state.job.message);
    assert.equal(state.job.progress.removed, 12);
    assert.equal(tg.state.messages.filter((m) => /crypto/.test(m.text)).length, 1);

    const everything = await scan(call, finished, { chats: ['-1001', '555'], filters: {} });
    assert.equal(everything.total, 130 - 12 + 5);
    const big = await call('telegram/delete', { resultId: everything.id, expected: everything.total });
    assert.equal(big.status, 200);
    assert.equal((await finished()).job.progress.removed, everything.total); // 123 + 5 across 3 batches
    assert.equal(tg.state.messages.length, 0);
  });

  it('resumes a saved session, drops a revoked one, and forget logs out remotely', async () => {
    const { call, store, tg } = await setupTg();
    store.value = { apiId: 1, apiHash: 'a'.repeat(32), session: 'revoked' };
    assert.equal((await call('telegram/resume', {})).status, 401);
    assert.equal(store.value, null);

    store.value = { apiId: 1, apiHash: 'a'.repeat(32), session: 'good' };
    const ok = await call('telegram/resume', {});
    assert.equal(ok.status, 200, ok.data.error);
    assert.equal(ok.data.telegram.user.name, 'Demo Telegram');

    const forgot = await call('telegram/forget', {});
    assert.equal(forgot.data.telegram.user, null);
    assert.equal(forgot.data.telegram.saved, false);
    assert.equal(tg.state.loggedOut, true);
  });
});
