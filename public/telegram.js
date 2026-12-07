// Telegram screen.
import { createFlow, ruleSummary } from './flow.js';
import { createPanel, resultsHtml, statusHtml } from './panel.js';

const KEY = 'callback.telegramApi';

export function initTelegram(deps) {
  const { $, el, api, guard, dial, AGES, apply, getState } = deps;
  $('telegram').innerHTML = `
    <div class="page">
      <section id="tg-connect">
        <h2>Connect Telegram</h2>
        <div class="surface">
          <div id="tg-saved" hidden>
            <button type="button" id="tg-resume" class="pill wide">Continue with my saved login</button>
            <p class="hint">Callback remembers your Telegram session on this computer, encrypted with Windows.
              <button type="button" class="text-button" id="tg-forget">Log out and forget it</button></p>
          </div>
          <p class="hint" id="tg-demo-hint" hidden>Demo mode: any API ID (like <code>12345</code>), any 32 letters/numbers as the hash,
            phone <code>+15551234567</code>, code <code>12345</code>.</p>
          <form id="tg-start">
            <p class="hint">Telegram's official login: your phone number, then the code Telegram sends you in the app.
              Every app needs its own free ID from Telegram: open <code>my.telegram.org</code>, log in, choose
              <b>API development tools</b> and create an app (any name). Copy the two values it shows.</p>
            <div id="tg-api-fields">
              <label>API ID<input id="tg-api-id" class="field" inputmode="numeric" autocomplete="off"></label>
              <label>API hash<input id="tg-api-hash" class="field" type="password" autocomplete="off" spellcheck="false"></label>
            </div>
            <label>Your phone number<input id="tg-phone" class="field" type="tel" placeholder="+15551234567" autocomplete="off"></label>
            <button type="submit" class="pill wide" id="tg-send">Send me a code</button>
          </form>
          <form id="tg-answer" hidden>
            <label><span id="tg-answer-label"></span><input id="tg-answer-input" class="field" autocomplete="off" spellcheck="false"></label>
            <p class="hint" id="tg-login-error" role="alert"></p>
            <div class="split">
              <button type="button" id="tg-cancel" class="chip-button">Cancel</button>
              <button type="submit" class="pill">Continue</button>
            </div>
          </form>
          <p class="hint">Your phone number, code and two-step password go only to Telegram, from this computer.
            Callback never sends them anywhere else. Deleted messages in private chats disappear for the other person too.</p>
        </div>
      </section>

      <section id="tg-app" hidden>
        <div id="tg-rules">
        <h2>Chats</h2>
        <div class="surface">
          <div class="split">
            <input id="tg-search" class="field" type="search" placeholder="Search chats">
            <span class="split"><button type="button" class="text-button" id="tg-all">Select all</button><button type="button" class="text-button" id="tg-none">Clear</button></span>
          </div>
          <div id="tg-chats" class="chat-list"></div>
        </div>
        <form id="tg-filters">
          <h2>What to remove</h2>
          <div class="columns">
            <div class="surface">
              <div class="eyebrow">When</div>
              <label class="dial" id="dial-tg-older"><span class="dial-label">Older than</span><output></output><input type="range" aria-label="Older than"></label>
              <fieldset><legend>Types <span class="hint">none picked = everything</span></legend>
                <div class="chips"><label><input type="checkbox" name="types" value="text"><span>text</span></label><label><input type="checkbox" name="types" value="media"><span>media</span></label></div>
              </fieldset>
            </div>
            <div class="surface">
              <div class="eyebrow">Content</div>
              <label>Only if it contains<input class="field" name="keywords" placeholder="word, another phrase"></label>
              <label>Keep if it contains<input class="field" name="keepKeywords" placeholder="word, another phrase"></label>
            </div>
          </div>
          <div class="actions sticky-actions">
            <button type="submit" class="pill" id="tg-preview">Find matches</button>
            <span class="hint">You review everything before anything is deleted.</span>
          </div>
        </form>
        </div>
        <div id="tg-review" hidden>
          <div class="review-head"><button type="button" id="tg-back" class="chip-button">← Change rules</button><span class="hint" id="tg-summary"></span></div>
          ${statusHtml('telegram')}
        ${resultsHtml('telegram', { where: 'Chat', delayHint: 'Telegram deletes up to 100 messages at once; the pause is between those batches.' })}
        </div>
      </section>
    </div>`;

  const olderThan = dial('dial-tg-older', AGES, '');
  const flow = createFlow({ $, rules: 'tg-rules', review: 'tg-review', back: 'tg-back', summary: 'tg-summary' });
  const chosen = new Set();
  const panel = createPanel({
    ...deps,
    prefix: 'telegram',
    noun: 'message',
    warning: 'This cannot be undone. In private chats the other person loses the message too.',
    describe: (m) => ({ title: m.text || (m.media ? '(media)' : ''), sub: m.media && m.text ? 'with media' : '', where: m.where, when: m.created }),
  });

  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (saved) {
      $('tg-api-id').value = saved.id ?? '';
      $('tg-api-hash').value = saved.hash ?? '';
    }
  } catch {
    /* ignore */
  }

  function renderChats() {
    const query = $('tg-search').value.trim().toLowerCase();
    const chats = (getState().telegram.dialogs ?? []).filter((c) => c.name.toLowerCase().includes(query));
    $('tg-chats').replaceChildren(
      ...chats.map((chat) => {
        const box = el('input', { type: 'checkbox', checked: chosen.has(chat.id) });
        box.addEventListener('change', () => (box.checked ? chosen.add(chat.id) : chosen.delete(chat.id)));
        return el('label', { className: 'row-item chat-row' }, box, el('span', { textContent: chat.name }), el('small', { textContent: chat.kind }));
      }),
    );
    if (!chats.length) $('tg-chats').append(el('p', { className: 'hint', textContent: 'No chats' }));
  }

  let lastChats = -1;
  function render(state) {
    const t = state.telegram;
    const connected = !!t.user;
    $('tg-connect').hidden = connected;
    $('tg-app').hidden = !connected;
    const step = t.login?.step;
    const asking = step === 'code' || step === 'password';
    $('tg-start').hidden = !!t.login && step !== 'error';
    $('tg-answer').hidden = !asking;
    $('tg-api-fields').hidden = t.builtIn;
    $('tg-demo-hint').hidden = !state.demo;
    $('tg-saved').hidden = !t.saved || !!t.login;
    $('tg-send').disabled = false;
    if (asking) {
      $('tg-answer-label').textContent = step === 'code' ? 'The code Telegram sent you' : 'Your Telegram two-step password';
      $('tg-answer-input').type = step === 'password' ? 'password' : 'text';
      $('tg-login-error').textContent = t.login.error;
    } else if (step === 'error') {
      $('tg-login-error').textContent = '';
    }
    if (!connected) return;
    if (lastChats !== t.dialogs.length) {
      lastChats = t.dialogs.length;
      renderChats();
    }
    const running = state.job?.status === 'running';
    $('tg-preview').disabled = running;
    panel.renderJob(state.job);
  }

  $('tg-start').addEventListener(
    'submit',
    guard(async (event) => {
      event.preventDefault();
      const id = $('tg-api-id').value.trim();
      const hash = $('tg-api-hash').value.trim();
      if (id || hash) localStorage.setItem(KEY, JSON.stringify({ id, hash }));
      $('tg-send').disabled = true;
      try {
        apply(await api('telegram/login/start', { apiId: id, apiHash: hash, phone: $('tg-phone').value }));
      } finally {
        $('tg-send').disabled = false;
      }
      const login = getState().telegram.login;
      if (login?.step === 'error') throw new Error(login.error);
      $('tg-answer-input').value = '';
      $('tg-answer-input').focus();
    }),
  );
  $('tg-answer').addEventListener(
    'submit',
    guard(async (event) => {
      event.preventDefault();
      const value = $('tg-answer-input').value;
      $('tg-answer-input').value = '';
      apply(await api('telegram/login/answer', { value }));
      // An accepted code or password finishes signing in in the background.
      for (let i = 0; i < 80; i++) {
        const t = getState().telegram;
        if (t.user || (t.login && t.login.step !== 'checking')) break;
        await new Promise((r) => setTimeout(r, 100));
        apply(await api('state'));
      }
      const login = getState().telegram.login;
      if (login?.step === 'error') throw new Error(login.error);
      $('tg-answer-input').focus();
    }),
  );
  $('tg-cancel').addEventListener('click', guard(async () => apply(await api('telegram/login/cancel', {}))));
  $('tg-resume').addEventListener('click', guard(async () => { apply(await api('telegram/resume', {})); panel.clear(); }));
  $('tg-forget').addEventListener('click', guard(async () => apply(await api('telegram/forget', {}))));
  $('tg-search').addEventListener('input', renderChats);
  $('tg-all').addEventListener('click', () => {
    for (const c of getState().telegram.dialogs) chosen.add(c.id);
    renderChats();
  });
  $('tg-none').addEventListener('click', () => {
    chosen.clear();
    renderChats();
  });
  $('tg-filters').addEventListener(
    'submit',
    guard(async (event) => {
      event.preventDefault();
      if (!chosen.size) throw new Error('Select at least one chat first.');
      const form = new FormData($('tg-filters'));
      const list = (name) => form.get(name).split(',').map((w) => w.trim()).filter(Boolean);
      panel.clear();
      const names = getState().telegram.dialogs.filter((c) => chosen.has(c.id)).map((c) => c.name);
      flow.show(
        'review',
        ruleSummary({
          days: olderThan(),
          keywords: list('keywords'),
          keep: list('keepKeywords'),
          extra: [names.length <= 2 ? `in ${names.join(', ')}` : `in ${names.length} chats`, form.getAll('types').length === 1 && `${form.getAll('types')[0]} only`],
        }),
      );
      apply(
        await api('telegram/scan', {
          chats: [...chosen],
          filters: { olderThanDays: olderThan(), types: form.getAll('types'), keywords: list('keywords'), keepKeywords: list('keepKeywords') },
        }),
      );
      $('telegram-status').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }),
  );

  return {
    render,
    update: panel.update,
    disconnect: async () => {
      apply(await api('telegram/disconnect', {}));
      chosen.clear();
      lastChats = -1;
      panel.clear();
      flow.show('rules');
    },
  };
}
