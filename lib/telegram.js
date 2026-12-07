// Telegram support, through Telegram's official client API (MTProto), the same one its own apps use.
// You sign in with your phone number and the code Telegram sends you. Needs a free api_id/api_hash
// from my.telegram.org, which Telegram requires of every app.
import { createRequire } from 'node:module';
import { StoppedError } from './discord.js';

export class TelegramError extends Error {
  constructor(message, { status = 0, fatal = false } = {}) {
    super(message);
    this.name = 'TelegramError';
    this.status = status;
    this.fatal = fatal;
  }
}

const friendly = (error) => {
  const code = String(error?.errorMessage ?? error?.message ?? error);
  if (/PHONE_NUMBER_INVALID/.test(code)) return 'Telegram does not accept that phone number. Use the international format, like +15551234567.';
  if (/PHONE_CODE_INVALID|PHONE_CODE_EMPTY/.test(code)) return 'That code is not right. Check the latest message from Telegram.';
  if (/PHONE_CODE_EXPIRED/.test(code)) return 'That code expired. Start again to get a new one.';
  if (/PASSWORD_HASH_INVALID/.test(code)) return 'Wrong two-step password.';
  if (/API_ID_INVALID/.test(code)) return 'Telegram rejected the API ID or hash. Copy them again from my.telegram.org.';
  if (/FLOOD/.test(code)) return 'Telegram says too many attempts. Wait a while and try again.';
  if (/AUTH_KEY|SESSION_REVOKED|USER_DEACTIVATED/.test(code)) return 'Telegram ended this session. Log in again.';
  return String(error?.message ?? error).slice(0, 200);
};
const retryable = (error) => /PHONE_CODE_INVALID|PHONE_CODE_EMPTY|PASSWORD_HASH_INVALID/.test(String(error?.errorMessage ?? error?.message));

/** The real thing, a thin wrapper over GramJS. Tests swap in a fake with the same methods. */
export class TelegramAccount {
  #client = null;
  #entities = new Map();

  constructor({ apiId, apiHash, session = '' }) {
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash);
    this.initialSession = session;
  }

  async #lib() {
    const require = createRequire(import.meta.url);
    const { TelegramClient, Api } = require('telegram');
    const { StringSession } = require('telegram/sessions');
    return { TelegramClient, Api, StringSession };
  }

  async #connect() {
    if (this.#client) return this.#client;
    const { TelegramClient, StringSession } = await this.#lib();
    const client = new TelegramClient(new StringSession(this.initialSession), this.apiId, this.apiHash, {
      connectionRetries: 3,
      deviceModel: 'Callback desktop',
    });
    client.setLogLevel?.('none');
    await client.connect();
    return (this.#client = client);
  }

  async login({ phone, askCode, askPassword, onError }) {
    const client = await this.#connect();
    await client.start({
      phoneNumber: async () => phone,
      phoneCode: askCode,
      password: askPassword,
      onError: async (error) => {
        onError?.(friendly(error));
        return !retryable(error); // retry a wrong code or password, stop on anything else
      },
    });
  }

  async me() {
    const client = await this.#connect();
    try {
      const me = await client.getMe();
      return { id: String(me.id), name: [me.firstName, me.lastName].filter(Boolean).join(' ') || me.username || 'You' };
    } catch (error) {
      throw new TelegramError(friendly(error), { status: 401, fatal: true });
    }
  }

  async dialogs() {
    const client = await this.#connect();
    const out = [];
    for (const d of await client.getDialogs({ limit: 400 })) {
      // Channels you only read have nothing of yours to delete.
      if (d.isChannel && !d.isGroup) continue;
      const id = String(d.id);
      this.#entities.set(id, d.entity);
      out.push({ id, name: d.title || d.name || `Chat ${id}`, kind: d.isUser ? 'private' : 'group' });
    }
    return out;
  }

  async *ownMessages(dialogId, signal) {
    const client = await this.#connect();
    const entity = this.#entities.get(String(dialogId));
    if (!entity) throw new TelegramError('Reload your chats first.');
    for await (const m of client.iterMessages(entity, { fromUser: 'me' })) {
      if (signal?.aborted) throw new StoppedError();
      yield { id: m.id, text: m.message ?? '', created: (m.date ?? 0) * 1000, media: !!m.media };
    }
  }

  async deleteMessages(dialogId, ids) {
    const client = await this.#connect();
    const entity = this.#entities.get(String(dialogId));
    if (!entity) throw new TelegramError('Reload your chats first.');
    await client.deleteMessages(entity, ids, { revoke: true });
  }

  async session() {
    return this.#client?.session.save() ?? '';
  }

  async logOut() {
    const client = await this.#connect();
    const { Api } = await this.#lib();
    await client.invoke(new Api.auth.LogOut());
  }

  async disconnect() {
    await this.#client?.destroy?.().catch(() => {});
    this.#client = null;
  }
}

// ---------- filters, scan, delete ----------

const words = (v) => (Array.isArray(v) ? v : []).map((w) => String(w).trim().toLowerCase()).filter(Boolean).slice(0, 50);

export function normalizeTelegramFilters(raw = {}) {
  const days = raw.olderThanDays === '' || raw.olderThanDays == null ? null : Number(raw.olderThanDays);
  if (days !== null && !(Number.isFinite(days) && days >= 0)) throw new Error('Invalid age.');
  const types = (Array.isArray(raw.types) ? raw.types : []).filter((t) => t === 'text' || t === 'media');
  return { olderThanDays: days, types, keywords: words(raw.keywords), keepKeywords: words(raw.keepKeywords) };
}

export function matchesTelegram(item, f, now = Date.now()) {
  if (f.olderThanDays !== null && item.created > now - f.olderThanDays * 86_400_000) return false;
  if (f.types.length && !f.types.includes(item.media ? 'media' : 'text')) return false;
  const text = item.text.toLowerCase();
  if (f.keywords.length && !f.keywords.some((w) => text.includes(w))) return false;
  if (f.keepKeywords.some((w) => text.includes(w))) return false;
  return true;
}

export async function scanTelegram(ctx, { account, dialogs, filters, found }) {
  for (const dialog of dialogs) {
    ctx.progress.current = dialog.name;
    for await (const m of account.ownMessages(dialog.id, ctx.signal)) {
      ctx.progress.scanned++;
      const item = {
        key: `${dialog.id}:${m.id}`,
        id: m.id,
        dialogId: dialog.id,
        where: dialog.name,
        text: m.text,
        created: m.created,
        media: m.media,
      };
      if (matchesTelegram(item, filters)) found.push(item);
      ctx.progress.found = found.length;
    }
  }
}

export async function removeTelegram(ctx, { account, items, onRemoved }) {
  const byDialog = new Map();
  for (const item of items) {
    if (!byDialog.has(item.dialogId)) byDialog.set(item.dialogId, []);
    byDialog.get(item.dialogId).push(item);
  }
  for (const [dialogId, list] of byDialog) {
    for (let i = 0; i < list.length; i += 100) {
      if (ctx.signal.aborted) throw new StoppedError();
      const batch = list.slice(i, i + 100);
      ctx.progress.current = batch[0].where;
      try {
        await withFloodWait(ctx, () => account.deleteMessages(dialogId, batch.map((m) => m.id)));
        ctx.progress.removed += batch.length;
        for (const item of batch) onRemoved?.(item);
      } catch (error) {
        if (error instanceof StoppedError || error.fatal) throw error;
        ctx.progress.failed += batch.length;
        ctx.log(`Could not delete ${batch.length} message(s) in ${batch[0].where}: ${friendly(error)}`);
      }
      ctx.progress.done += batch.length;
      await ctx.client.sleep(ctx.delays.delete, ctx.signal);
    }
  }
}

async function withFloodWait(ctx, action) {
  for (let tries = 0; ; tries++) {
    try {
      return await action();
    } catch (error) {
      const seconds = Number(error?.seconds);
      if (!seconds || tries >= 5 || seconds > 900) throw error;
      ctx.log(`Telegram asked us to wait ${seconds}s`);
      ctx.client.onWait?.(`Telegram rate limit, waiting ${seconds}s`);
      await ctx.client.sleep((seconds + 1) * 1000, ctx.signal);
    }
  }
}
