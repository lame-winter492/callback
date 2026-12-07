// A fake Discord API with made-up data, for tests and `npm run demo`.
import http from 'node:http';
import { snowflakeFromMs } from '../lib/filters.js';

export const ME = '100000000000000001';
const FRIEND = '100000000000000002';
const DAY = 86_400_000;

export function createMock({ now = Date.now() } = {}) {
  let counter = 0;
  const message = (channelId, author, daysAgo, content, extra = {}) => ({
    id: (BigInt(snowflakeFromMs(now - daysAgo * DAY)) + BigInt(++counter)).toString(),
    channel_id: channelId,
    author: { id: author },
    content,
    type: 0,
    pinned: false,
    attachments: [],
    embeds: [],
    ...extra,
  });

  const guildId = '200000000000000001';
  const general = '300000000000000001';
  const memes = '300000000000000002';
  const dm = '400000000000000001';
  const channels = [
    { id: general, guild_id: guildId, name: 'general', type: 0, position: 0 },
    { id: memes, guild_id: guildId, name: 'memes', type: 0, position: 1 },
  ];

  const lines = [
    'who is up for a game tonight',
    'is a 650W PSU enough for this?',
    'hot take: tabs over spaces',
    'my crypto is doing great',
    'look at https://example.com/cat',
    'gg everyone',
  ];
  const messages = [];
  // More than one search page (25) in #general, to exercise paging.
  for (let i = 0; i < 60; i++) messages.push(message(general, ME, i * 7 + 1, lines[i % lines.length]));
  for (let i = 0; i < 10; i++) messages.push(message(general, FRIEND, i * 9 + 2, 'a message from someone else'));
  messages.push(message(general, ME, 3, 'pinned server rules', { pinned: true }));
  messages.push(message(general, ME, 4, '', { type: 3 })); // system message, not deletable
  messages.push(
    message(memes, ME, 12, 'beach day', {
      attachments: [{ filename: 'beach.png', url: 'https://cdn.discordapp.com/x/beach.png', content_type: 'image/png' }],
    }),
  );
  messages.push(message(memes, FRIEND, 20, 'funny', { reactions: [{ me: true, emoji: { name: '😂', id: null } }] }));
  messages.push(
    message(memes, FRIEND, 40, 'also funny', {
      reactions: [
        { me: true, emoji: { name: 'kek', id: '500000000000000001' } },
        { me: false, emoji: { name: '👍', id: null } },
      ],
    }),
  );
  for (let i = 0; i < 8; i++) messages.push(message(dm, ME, i * 30 + 5, `dm message ${i + 1}`));
  messages.push(message(dm, FRIEND, 6, 'reply from friend'));

  // Fake Reddit account: 130 comments (more than one page of 100) and a few posts.
  const thing = (prefix, i) => `${prefix}_demo${String(i).padStart(3, '0')}`;
  const redditComments = Array.from({ length: 130 }, (_, i) => ({
    name: thing('t1', i),
    subreddit: i % 3 === 0 ? 'gaming' : 'pcmasterrace',
    body: i % 10 === 0 ? `my crypto take number ${i}` : `comment number ${i}`,
    link_title: 'Some thread',
    created_utc: (now - (i * 6 + 1) * DAY) / 1000,
    score: i % 7,
    permalink: `/r/gaming/comments/x/y/${i}/`,
  }));
  const redditPosts = Array.from({ length: 6 }, (_, i) => ({
    name: thing('t3', i),
    subreddit: 'gaming',
    title: `My post ${i}`,
    selftext: i % 2 ? 'self text' : '',
    is_self: i % 2 === 1,
    created_utc: (now - (i * 40 + 3) * DAY) / 1000,
    score: 10 + i,
    permalink: `/r/gaming/comments/p/${i}/`,
  }));
  const redditState = { comments: redditComments, posts: redditPosts, edited: [] };

  const xState = { deleted: [], gone: new Set(), rateLimitNext: 0 };
  function xMock(req, url, parts, raw, reply) {
    const path = `/${parts.join('/')}`;
    const needsAuth = path.startsWith('/i/api/');
    if (needsAuth && (req.headers['x-csrf-token'] !== 'csrf-demo' || !String(req.headers.authorization).startsWith('Bearer '))) {
      return reply(403, { errors: [{ code: 353 }] });
    }
    if (path === '/') {
      res_html(reply);
      return;
    }
    if (path === '/main.js') {
      return reply(200, 'var a={queryId:"QID_DELETE",operationName:"DeleteTweet",operationType:"mutation"};');
    }
    if (path === '/i/api/1.1/account/settings.json') return reply(200, { screen_name: 'demo_x' });
    if (parts[0] === 'i' && parts[3] === 'QID_DELETE' && parts[4] === 'DeleteTweet' && req.method === 'POST') {
      if (xState.rateLimitNext > 0) {
        xState.rateLimitNext--;
        return reply(429, {});
      }
      const id = JSON.parse(raw).variables.tweet_id;
      if (xState.gone.has(id)) return reply(200, { errors: [{ message: 'Tweet not found' }] });
      xState.deleted.push(id);
      return reply(200, { data: { delete_tweet: { tweet_results: {} } } });
    }
    return reply(404, {});
  }
  // The home page, as JSON-less HTML: reply() sends JSON, so this one writes text itself.
  function res_html(reply) {
    reply(200, '<html><script src="/x/main.js"></script></html>');
  }

  function reddit(req, url, parts, raw, reply) {
    if (req.headers.authorization !== 'Bearer demo-token') return reply(401, { message: 'Unauthorized' });
    const path = `/${parts.join('/')}`;
    if (path === '/api/v1/me') return reply(200, { name: 'demo_user', id: 'demo1' });
    const listing = parts[0] === 'user' && parts[1] === 'demo_user' ? parts[2] : null;
    if (listing === 'comments' || listing === 'submitted') {
      const all = listing === 'comments' ? redditState.comments : redditState.posts;
      const limit = Number(url.searchParams.get('limit')) || 25;
      const after = url.searchParams.get('after');
      const start = after ? all.findIndex((x) => x.name === after) + 1 : 0;
      const slice = all.slice(start, start + limit);
      return reply(200, {
        data: {
          after: start + limit < all.length ? slice.at(-1).name : null,
          children: slice.map((data) => ({ data })),
        },
      });
    }
    if (req.method === 'POST') {
      const form = new URLSearchParams(raw);
      if (path === '/api/editusertext') {
        redditState.edited.push(form.get('thing_id'));
        return reply(200, { json: { errors: [] } });
      }
      if (path === '/api/del') {
        const id = form.get('id');
        const list = id.startsWith('t1_') ? redditState.comments : redditState.posts;
        const index = list.findIndex((x) => x.name === id);
        if (index < 0) return reply(404, { message: 'Not Found' });
        list.splice(index, 1);
        return reply(200, {});
      }
    }
    return reply(404, { message: 'Not found' });
  }

  const state = { messages, requests: [], archived: new Set(), rateLimitNext: 0, reddit: redditState, x: xState };
  const byNewest = (a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://mock');
    const parts = url.pathname.split('/').filter(Boolean);
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const reply = (status, data) => {
        res.writeHead(status, { 'Content-Type': typeof data === 'string' ? 'text/plain' : 'application/json' });
        res.end(data === undefined ? '' : typeof data === 'string' ? data : JSON.stringify(data));
      };
      state.requests.push(`${req.method} ${url.pathname}`);

      // Fake X lives under /x.
      if (parts[0] === 'x') return xMock(req, url, parts.slice(1), raw, reply);

      // Fake Reddit lives under /reddit.
      if (parts[0] === 'reddit') return reddit(req, url, parts.slice(1), raw, reply);

      const body = raw ? JSON.parse(raw) : {};

      if (req.headers.authorization !== 'demo-token') return reply(401, { message: '401: Unauthorized' });
      if (state.rateLimitNext > 0) {
        state.rateLimitNext--;
        return reply(429, { retry_after: 0.01 });
      }

      const q = url.searchParams;
      const path = `/${parts.join('/')}`;
      if (path === '/users/@me') return reply(200, { id: ME, username: 'demo', global_name: 'Demo User' });
      if (path === '/users/@me/guilds') return reply(200, [{ id: guildId, name: 'Gaming Community' }]);
      if (path === '/users/@me/channels' && req.method === 'POST') return reply(200, { id: '400000000000000099' });
      if (path === '/users/@me/channels') {
        return reply(200, [{ id: dm, type: 1, recipients: [{ id: '4242', username: 'sarah_gaming', avatar: 'abc123' }] }]);
      }
      if (path === '/users/@me/relationships') {
        return reply(200, [
          { id: '4242', type: 1, since: '2021-03-04T00:00:00Z' },
          { id: '4343', type: 1, since: '2020-01-01T00:00:00Z', user: { id: '4343', username: 'lonely_friend' } },
        ]);
      }
      if (parts[0] === 'guilds' && parts[2] === 'channels') return reply(200, channels);

      if (path.endsWith('/messages/search')) {
        const inScope = parts[0] === 'guilds' ? channels.map((c) => c.id) : [parts[1]];
        const only = q.getAll('channel_id');
        const found = state.messages
          .filter((m) => inScope.includes(m.channel_id) && (!only.length || only.includes(m.channel_id)))
          .filter((m) => m.author.id === q.get('author_id'))
          .filter((m) => !q.get('max_id') || BigInt(m.id) < BigInt(q.get('max_id')))
          .filter((m) => !q.get('min_id') || BigInt(m.id) > BigInt(q.get('min_id')))
          .sort(byNewest);
        return reply(200, { total_results: found.length, messages: found.slice(0, 25).map((m) => [{ ...m, hit: true }]) });
      }

      if (parts[0] === 'channels' && parts[2] === 'messages' && parts.length === 3) {
        const before = q.get('before');
        const found = state.messages
          .filter((m) => m.channel_id === parts[1] && (!before || BigInt(m.id) < BigInt(before)))
          .sort(byNewest);
        return reply(200, found.slice(0, Number(q.get('limit')) || 50));
      }

      if (parts[0] === 'channels' && parts.length === 2 && req.method === 'PATCH') {
        if (body.archived === false) state.archived.delete(parts[1]);
        return reply(200, {});
      }

      if (parts[0] === 'channels' && parts[2] === 'messages') {
        const target = state.messages.find((m) => m.channel_id === parts[1] && m.id === parts[3]);
        if (!target) return reply(404, { message: 'Unknown Message', code: 10008 });
        if (state.archived.has(parts[1])) return reply(400, { message: 'Thread is archived', code: 50083 });
        if (parts[4] === 'reactions') {
          const emoji = decodeURIComponent(parts[5]);
          const reaction = target.reactions.find(
            (r) => (r.emoji.id ? `${r.emoji.name}:${r.emoji.id}` : r.emoji.name) === emoji,
          );
          if (reaction) reaction.me = false;
          return reply(204);
        }
        if (target.author.id !== ME) return reply(403, { message: 'Missing Permissions', code: 50013 });
        if (req.method === 'PATCH') {
          target.content = body.content;
          return reply(200, target);
        }
        if (req.method === 'DELETE') {
          state.messages.splice(state.messages.indexOf(target), 1);
          return reply(204);
        }
      }
      return reply(404, { message: 'Not found' });
    });
  });

  return { server, state, ids: { guildId, general, memes, dm } };
}
