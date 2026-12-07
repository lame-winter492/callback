// The website runs the app's real screens (copied from public/ into app/ by scripts/build-demo.mjs).
// This file stands in for server.js: it answers the app's /api/ calls from made-up data, in the page.
// Nothing is sent anywhere.
import { matches, normalizeFilters, snowflakeFromMs } from './app/filters.js';

const DAY = 86_400_000;
const ago = (days, minutes = 0) => Date.now() - days * DAY - minutes * 60_000;
const id = (days, n = 0) => String(BigInt(snowflakeFromMs(ago(days))) + BigInt(n));

// ---------- Discord ----------

const user = { id: id(2000), name: 'You', username: 'you', avatar: null };
const guilds = [
  { id: id(900), name: 'Friday Night Games', channels: ['general', 'gaming', 'clips'] },
  { id: id(800), name: 'Study Hall', channels: ['homework-help', 'memes'] },
  { id: id(700), name: 'Synth Corner', channels: ['patches', 'off-topic'] },
].map((g) => ({ ...g, image: '', channels: g.channels.map((name, i) => ({ id: id(600, i + g.name.length * 10), name, forum: false })) }));

const dms = ['Sam', 'Alex', 'Jordan', 'Priya'].map((name, i) => ({
  id: id(500 - i * 30),
  name,
  group: false,
  image: '',
  opened: ago(500 - i * 30),
  last: ago(i * 9 + 1),
  friendSince: ago(600 - i * 40),
}));

const said = {
  general: ['ok who ate the last of the pizza', 'brb my cat is on the keyboard', 'i am never playing that map again', 'movie night is still on?'],
  gaming: ['my minecraft server ip is back up', 'that was lag, i swear', 'gg, one more?', 'selling my old controller, dm me'],
  clips: ['look at this clutch https://example.com/clip', 'ignore the audio on this one'],
  'homework-help': ['wait the essay is due tomorrow??', 'can someone explain question 4', 'never mind, got it'],
  memes: ['this one is about me', 'ngl that was my worst take ever'],
  patches: ['uploading the bass patch tonight', 'the filter envelope is the whole trick'],
  'off-topic': ['coffee is a personality now', 'anyone else awake'],
  Sam: ['you still have my charger', 'ok that was embarrassing, forget i said it', 'see you at 7'],
  Alex: ['happy birthday, you old man', 'sending the address now'],
  Jordan: ['no way you actually did that'],
  Priya: ['thanks for the notes', 'i owe you one'],
};

/** channel id -> { where, messages (newest first, shaped like Discord's) } */
const channels = new Map();
let age = 3;
const addChannel = (channelId, key, where) => {
  const messages = (said[key] ?? []).map((content, i) => {
    age = (age * 7 + 41) % 1100;
    const days = age + i;
    return {
      id: id(days, i + channels.size * 100),
      content,
      pinned: content.includes('server ip'),
      attachments: content === 'this one is about me' ? [{ filename: 'me.png', content_type: 'image/png' }] : [],
      timestamp: new Date(ago(days)).toISOString(),
    };
  });
  messages.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  channels.set(channelId, { key, where, messages });
};
for (const g of guilds) for (const c of g.channels) addChannel(c.id, c.name, `${g.name} #${c.name}`);
for (const d of dms) addChannel(d.id, d.name, d.name);

function discordMatches(targets, filters, mode) {
  const wanted = new Set();
  for (const t of targets ?? []) {
    if (t.channelId) wanted.add(t.channelId);
    else for (const c of guilds.find((g) => g.id === t.guildId)?.channels ?? []) wanted.add(c.id);
  }
  const found = [];
  let scanned = 0;
  for (const channelId of wanted) {
    const channel = channels.get(channelId);
    if (!channel) continue;
    channel.messages.forEach((m, i) => {
      scanned++;
      if (!matches(m, filters) || (mode === 'reactions' && i % 2)) return;
      found.push({
        key: `${channelId}:${m.id}`,
        channelId,
        content: m.content,
        attachments: m.attachments,
        timestamp: m.timestamp,
        where: channel.where,
        ...(mode === 'reactions' ? { emojiName: i % 4 ? '+1' : 'heart' } : {}),
      });
    });
  }
  return { found, scanned };
}

function chat(channelId) {
  const channel = channels.get(channelId);
  if (!channel) return { messages: [], more: false };
  const other = { id: '2', name: dms.some((d) => d.id === channelId) ? channel.key : 'Sam', image: '' };
  const messages = [...channel.messages].reverse().flatMap((m) => {
    const base = { edited: false, system: false, attachments: [], embeds: 0, reactions: [], replyTo: '' };
    const time = Date.parse(m.timestamp);
    return [
      { ...base, id: `${m.id}0`, mine: false, author: other, time: time - 120_000, content: 'wait what happened' },
      { ...base, id: m.id, mine: true, author: { id: user.id, name: user.name, image: '' }, time, content: m.content },
    ];
  });
  return { messages, more: false };
}

// ---------- Reddit, X, Telegram ----------

const redditUser = { name: 'you' };
let redditItems = [
  ['post', 'food', 'Hot take: pineapple is fine, actually', 'I said what I said.'],
  ['post', 'buildapc', 'Which GPU should I get for $200?', 'Mostly older games.'],
  ['comment', 'AskReddit', 'What is a small thing that annoys you?', 'This. So much this.'],
  ['post', 'CasualConversation', 'I rated every cereal in my pantry', ''],
  ['comment', 'pics', 'My dog learned to open the fridge', 'edit: thanks for the gold kind stranger'],
  ['comment', 'gaming', 'Unpopular opinion: water levels are good', 'delete your account'],
  ['comment', 'buildapc', 'First build, did I do this right?', 'your cable management is a crime'],
].map(([kind, subreddit, title, text], i) => ({ key: `t${i}`, kind, subreddit, title, text, created: ago(40 + i * 190) }));

let tweets = [
  ['mondays should be illegal', 'tweet', 3],
  ['@jordan no way you actually did that', 'reply', 1],
  ['RT @someone: 10 productivity hacks that changed my life', 'retweet', 0],
  ['starting a podcast. more soon', 'tweet', 250],
  ['the podcast is not happening', 'tweet', 12],
  ['hot take: tabs over spaces', 'tweet', 2],
  ['@priya send me the recipe', 'reply', 0],
  ['my crypto is doing great', 'tweet', 1],
].map(([text, kind, likes], i) => ({ key: `x${i}`, text, kind, likes, created: ago(60 + i * 240) }));

const dialogs = [
  { id: '101', name: 'Flatmates', kind: 'group' },
  { id: '102', name: 'Climbing group', kind: 'group' },
  { id: '103', name: 'Family', kind: 'group' },
  { id: '104', name: 'Work shifts', kind: 'group' },
  { id: '105', name: 'Sam', kind: 'private' },
];
let telegramItems = [
  ['101', 'sending the wifi password here so I remember', false],
  ['102', 'running 10 min late', false],
  ['103', 'look at this dog', true],
  ['104', 'can someone cover Thursday?', false],
  ['101', 'never mind, found my keys', false],
  ['105', 'that photo of me has to go', true],
  ['102', 'who has the spare harness', false],
].map(([dialogId, text, media], i) => ({
  key: `tg${i}`,
  dialogId,
  text,
  media,
  where: dialogs.find((d) => d.id === dialogId).name,
  created: ago(25 + i * 160),
}));

/** The age and word rules the other three platforms share. */
function common(item, raw, text) {
  const words = (list) => (list ?? []).map((w) => w.toLowerCase());
  const haystack = text.toLowerCase();
  const keywords = words(raw.keywords);
  if (raw.olderThanDays !== '' && raw.olderThanDays != null && item.created > ago(Number(raw.olderThanDays))) return false;
  if (keywords.length && !keywords.some((w) => haystack.includes(w))) return false;
  return !words(raw.keepKeywords).some((w) => haystack.includes(w));
}

// ---------- jobs ----------

let job = null;
let timer = null;
let auto = null;
const results = {}; // platform -> { id, mode, items }
let serial = 0;

function startJob(kind, total) {
  clearInterval(timer);
  job = {
    id: `job${++serial}`,
    kind,
    status: 'running',
    message: '',
    log: [],
    progress: { total, done: 0, found: 0, scanned: 0, removed: 0, failed: 0, skipped: 0, current: '' },
  };
  return job;
}
const log = (line) => job.log.push({ time: Date.now(), line });

function scan(platform, kind, found, scanned, mode = 'messages') {
  results[platform] = { id: `r${++serial}`, mode, items: found };
  const current = startJob(kind, 0);
  timer = setInterval(() => {
    clearInterval(timer);
    Object.assign(current.progress, { found: found.length, scanned });
    current.status = 'done';
    log(`Preview finished: ${found.length} matches`);
  }, 700);
}

function remove(platform, kind, body, onGone) {
  const batch = results[platform];
  if (!batch || body.resultId !== batch.id) throw new Error('The preview changed. Run it again.');
  const excluded = new Set(body.excluded);
  const items = batch.items.filter((item) => !excluded.has(item.key));
  if (!items.length) throw new Error('Nothing selected.');
  const current = startJob(kind, items.length);
  if (body.archive) log('Demo: the downloaded app saves your archive here, before deleting');
  // Quicker than the real app, which pauses between deletions.
  const step = Math.min(260, 4000 / items.length);
  timer = setInterval(() => {
    const item = items.shift();
    batch.items = batch.items.filter((x) => x !== item);
    onGone(item);
    current.progress.removed++;
    current.progress.done++;
    current.progress.current = (item.content ?? item.text ?? item.title ?? '').slice(0, 60);
    if (!items.length) {
      clearInterval(timer);
      current.status = 'done';
      log(`Deleted ${current.progress.removed}`);
    }
  }, step);
}

const state = () => ({
  demo: true,
  user,
  reddit: redditUser,
  x: { user: { name: 'you' }, available: true, archive: tweets.length },
  telegram: { user: { name: 'You' }, login: null, saved: false, builtIn: true, dialogs },
  job: job && { ...job, resultId: results[platformOf(job.kind)]?.id ?? null, resultCount: results[platformOf(job.kind)]?.items.length ?? 0 },
  auto,
  package: null,
});
const platformOf = (kind) => (kind.includes('-') ? kind.split('-')[0] : 'discord');

const page = (platform, query) => {
  const store = results[platform];
  const offset = Number(query.get('offset')) || 0;
  return {
    id: store?.id ?? null,
    mode: store?.mode ?? 'messages',
    total: store?.items.length ?? 0,
    items: store?.items.slice(offset, offset + (Number(query.get('limit')) || 100)) ?? [],
  };
};

const filesNeedApp = () => {
  throw new Error('This is a demo with made-up data. Importing your files works in the downloaded app.');
};

const routes = {
  state,
  targets: () => ({ guilds: guilds.map(({ id: guildId, name, image }) => ({ id: guildId, name, image })), dms }),
  channels: (_body, query) => guilds.find((g) => g.id === query.get('guild'))?.channels ?? [],
  chat: (_body, query) => chat(query.get('channel')),
  scan: (body) => {
    if (!body.targets?.length) throw new Error('Select at least one server, channel or DM.');
    const { found, scanned } = discordMatches(body.targets, normalizeFilters(body.filters), body.mode);
    scan('discord', 'scan', found, scanned, body.mode);
    return state();
  },
  results: (_body, query) => page('discord', query),
  delete: (body) => {
    remove('discord', 'delete', body, (item) => {
      if (results.discord.mode === 'reactions') return;
      const channel = channels.get(item.channelId);
      channel.messages = channel.messages.filter((m) => `${item.channelId}:${m.id}` !== item.key);
    });
    return state();
  },
  stop: () => {
    clearInterval(timer);
    if (job?.status === 'running') Object.assign(job, { status: 'stopped', message: 'Stopped.' });
    return state();
  },
  auto: (body) => {
    auto = { keepDays: body.keepDays, targets: body.targets.map((t) => t.name), nextRun: Date.now() + DAY, lastRun: Date.now(), total: 0 };
    return state();
  },
  'auto/off': () => {
    auto = null;
    return state();
  },
  package: filesNeedApp,

  'reddit/scan': ({ filters: f }) => {
    const subs = (f.subreddits ?? []).map((s) => s.replace(/^\/?r\//, '').toLowerCase());
    const found = redditItems.filter(
      (item) =>
        (item.kind === 'post' ? f.posts : f.comments) &&
        (!subs.length || subs.includes(item.subreddit.toLowerCase())) &&
        common(item, f, `${item.title} ${item.text}`),
    );
    scan('reddit', 'reddit-scan', found, redditItems.length);
    return state();
  },
  'reddit/results': (_body, query) => page('reddit', query),
  'reddit/delete': (body) => {
    remove('reddit', 'reddit-delete', body, (item) => (redditItems = redditItems.filter((x) => x.key !== item.key)));
    return state();
  },

  'x/scan': ({ filters: f }) => {
    const keep = Number(f.keepLikes);
    const found = tweets.filter(
      (t) => f[`${t.kind === 'reply' ? 'replie' : t.kind}s`] && !(keep > 0 && t.likes >= keep) && common(t, f, t.text),
    );
    scan('x', 'x-scan', found, tweets.length);
    return state();
  },
  'x/results': (_body, query) => page('x', query),
  'x/delete': (body) => {
    remove('x', 'x-delete', body, (item) => (tweets = tweets.filter((t) => t.key !== item.key)));
    return state();
  },
  'x/archive': filesNeedApp,
  'x/sample': state,

  'telegram/scan': ({ chats, filters: f }) => {
    const found = telegramItems.filter(
      (m) => chats.includes(m.dialogId) && (!f.types.length || f.types.includes(m.media ? 'media' : 'text')) && common(m, f, m.text),
    );
    scan('telegram', 'telegram-scan', found, telegramItems.length);
    return state();
  },
  'telegram/results': (_body, query) => page('telegram', query),
  'telegram/delete': (body) => {
    remove('telegram', 'telegram-delete', body, (item) => (telegramItems = telegramItems.filter((m) => m.key !== item.key)));
    return state();
  },
};

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init = {}) => {
  if (typeof input !== 'string' || !input.startsWith('/api/')) return realFetch(input, init);
  const url = new URL(input, location.origin);
  const route = routes[url.pathname.slice('/api/'.length)];
  try {
    if (!route) throw new Error('This part works in the downloaded app.');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    return Response.json(route(body, url.searchParams));
  } catch (error) {
    return Response.json({ error: error.message }, { status: 400 });
  }
};

// Open on the Discord screen with the servers already picked, so there is something to press.
addEventListener('load', () => {
  const list = document.getElementById('list');
  const observer = new MutationObserver(() => {
    if (!list.querySelector('input[data-key]')) return;
    observer.disconnect();
    document.getElementById('select-all').click();
  });
  observer.observe(list, { childList: true });
  document.querySelector('#picker [data-platform="discord"]').click();
});
