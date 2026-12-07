// `npm run demo`: the real app against the fake Discord. No account needed.
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp, listen } from '../server.js';
import { createMock } from './mock-discord.js';
import { createFakeTelegram } from './mock-telegram.js';

const mock = createMock();
const apiBase = await listen(mock.server, 0);
const tg = createFakeTelegram();
let memory = null;
const app = createApp({
  apiBase,
  redditApi: `${apiBase}/reddit`,
  x: { base: `${apiBase}/x`, fetch: (u, i) => fetch(u, i), getCsrf: async () => 'csrf-demo' },
  telegram: {
    factory: tg.factory,
    store: { has: () => !!memory, load: async () => memory, save: async (v) => (memory = v), clear: async () => (memory = null) },
  },
  demo: true, archiveDir: path.join(tmpdir(), 'callback-demo-archive') });
const url = await listen(app, Number(process.env.PORT) || 4748);
console.log(`Demo running at ${url}`);
