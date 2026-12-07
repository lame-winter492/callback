// A fake Telegram account with made-up chats, with the same methods as TelegramAccount.
export function createFakeTelegram({ now = Date.now() } = {}) {
  const DAY = 86_400_000;
  const state = { messages: [], deleted: [], loggedOut: false, codeAttempts: [], needsPassword: false };
  let counter = 0;
  const add = (dialogId, daysAgo, text, media = false) =>
    state.messages.push({ dialogId, id: ++counter, text, created: now - daysAgo * DAY, media });
  for (let i = 0; i < 130; i++) add('-1001', i * 3 + 1, i % 10 === 0 ? `crypto talk ${i}` : `group message ${i}`);
  for (let i = 0; i < 5; i++) add('555', i * 20 + 2, `hello friend ${i}`, i === 0);
  const chats = [
    { id: '-1001', name: 'Gaming group', kind: 'group' },
    { id: '555', name: 'Sarah', kind: 'private' },
  ];

  const factory = ({ session = '' } = {}) => ({
    async login({ phone, askCode, askPassword, onError }) {
      if (phone !== '+15551234567') throw new Error('Telegram does not accept that phone number.');
      for (;;) {
        const code = await askCode();
        state.codeAttempts.push(code);
        if (code === '12345') break;
        onError('That code is not right. Check the latest message from Telegram.');
      }
      if (state.needsPassword) {
        for (;;) {
          if ((await askPassword()) === 'hunter2') break;
          onError('Wrong two-step password.');
        }
      }
    },
    async me() {
      if (session === 'revoked') throw Object.assign(new Error('Telegram ended this session. Log in again.'), { fatal: true });
      return { id: '1', name: 'Demo Telegram' };
    },
    async dialogs() {
      return chats;
    },
    async *ownMessages(dialogId, signal) {
      for (const m of state.messages.filter((x) => x.dialogId === dialogId).sort((a, b) => b.id - a.id)) {
        if (signal?.aborted) throw new Error('stopped');
        yield m;
      }
    },
    async deleteMessages(dialogId, ids) {
      if (ids.length > 100) throw new Error('too many ids');
      for (const id of ids) {
        const index = state.messages.findIndex((m) => m.dialogId === dialogId && m.id === id);
        if (index >= 0) state.messages.splice(index, 1);
        state.deleted.push(`${dialogId}:${id}`);
      }
    },
    async session() {
      return 'session-string';
    },
    async logOut() {
      state.loggedOut = true;
    },
    async disconnect() {},
  });
  return { factory, state };
}
