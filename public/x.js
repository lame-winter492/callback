// X screen.
import { createFlow, ruleSummary } from './flow.js';
import { createPanel, resultsHtml, statusHtml } from './panel.js';

export function initX(deps) {
  const { $, el, api, guard, dial, AGES, apply, getState, showError } = deps;
  $('x').innerHTML = `
    <div class="page">
      <section id="x-connect">
        <h2>Connect X</h2>
        <div class="surface">
          <p class="hint" id="x-browser-note" hidden>X sign-in needs the Callback desktop app.</p>
          <div id="x-login">
            <div class="warning">
              <strong>Read this first.</strong> X has no free official way for apps to delete tweets, so Callback signs in on x.com
              like a browser and sends X's own website requests. X's terms forbid automation like this and X can lock or limit the account.
              X may also change its website at any time and break this. Deletions are permanent.
            </div>
            <button type="button" id="x-login-button" class="pill wide">Log in with X</button>
            <p class="hint">Opens X's real sign-in page in its own window; you type your password there, not here.
              X's own cookies are remembered between launches so the next login is one click;
              <button type="button" class="text-button" id="x-forget">forget my X login</button>.</p>
          </div>
          <div id="x-demo" hidden>
            <p class="hint">Demo mode: this connects to a pretend X account.</p>
            <button type="button" id="x-demo-button" class="pill wide">Connect</button>
          </div>
        </div>
      </section>

      <section id="x-app" hidden>
        <div id="x-rules">
        <h2>Your tweets</h2>
        <div class="surface">
          <p class="hint">X does not let outside apps list your old tweets, so Callback reads them from your X data archive.
            In X: <b>Settings → Your account → Download an archive of your data</b>. X emails you when it is ready (up to a day).
            Import the .zip here.</p>
          <div class="split">
            <span id="x-archive-state"></span>
            <label class="pill" for="x-archive-file">Import archive .zip</label>
            <input id="x-archive-file" type="file" accept=".zip" hidden>
            <button type="button" id="x-sample" class="chip-button" hidden>Use sample tweets (demo)</button>
          </div>
        </div>
        <form id="x-filters">
          <h2>What to remove</h2>
          <div class="surface switches">
            <label class="switch"><span>Tweets<small>Your own posts.</small></span><input type="checkbox" name="tweets" checked></label>
            <label class="switch"><span>Replies<small>Replies to other people.</small></span><input type="checkbox" name="replies" checked></label>
            <label class="switch"><span>Retweets<small>Posts you reposted.</small></span><input type="checkbox" name="retweets" checked></label>
          </div>
          <div class="columns">
            <div class="surface">
              <div class="eyebrow">When</div>
              <label class="dial" id="dial-x-older"><span class="dial-label">Older than</span><output></output><input type="range" aria-label="Older than"></label>
              <label>Keep tweets with at least this many likes<input class="field" name="keepLikes" inputmode="numeric" placeholder="e.g. 100, empty = no limit"></label>
            </div>
            <div class="surface">
              <div class="eyebrow">Content</div>
              <label>Only if it contains<input class="field" name="keywords" placeholder="word, another phrase"></label>
              <label>Keep if it contains<input class="field" name="keepKeywords" placeholder="word, another phrase"></label>
            </div>
          </div>
          <div class="actions sticky-actions">
            <button type="submit" class="pill" id="x-preview">Find matches</button>
            <span class="hint">You review everything before anything is deleted. X limits how fast tweets can be deleted, so big batches pause now and then.</span>
          </div>
        </form>
        </div>
        <div id="x-review" hidden>
          <div class="review-head"><button type="button" id="x-back" class="chip-button">← Change rules</button><span class="hint" id="x-summary"></span></div>
          ${statusHtml('x')}
        ${resultsHtml('x', { where: 'Type', delayHint: 'Longer pauses are gentler on X and less likely to get your account flagged.' })}
        </div>
      </section>
    </div>`;

  const olderThan = dial('dial-x-older', AGES, '');
  const flow = createFlow({ $, rules: 'x-rules', review: 'x-review', back: 'x-back', summary: 'x-summary' });
  const panel = createPanel({
    ...deps,
    prefix: 'x',
    noun: 'tweet',
    warning: 'This cannot be undone. Deleted tweets are gone from your profile.',
    describe: (t) => ({ title: t.text, sub: t.likes ? `${t.likes} likes` : '', where: t.kind, when: t.created }),
  });

  function render(state) {
    const x = state.x;
    const connected = !!x.user;
    $('x-connect').hidden = connected;
    $('x-app').hidden = !connected;
    const desktop = !!window.callbackDesktop && !state.demo;
    $('x-login').hidden = !desktop;
    $('x-demo').hidden = !state.demo;
    $('x-browser-note').hidden = desktop || state.demo;
    if (!connected) return;
    $('x-sample').hidden = !state.demo;
    $('x-archive-state').textContent = x.archive ? `${x.archive.toLocaleString()} tweets loaded` : 'No archive imported yet';
    const running = state.job?.status === 'running';
    $('x-preview').disabled = running || !x.archive;
    panel.renderJob(state.job);
  }

  const connect = async () => {
    apply(await api('x/connect', {}));
    panel.clear();
  };

  $('x-login-button').addEventListener(
    'click',
    guard(async () => {
      const button = $('x-login-button');
      button.disabled = true;
      button.textContent = 'Waiting for X…';
      try {
        const result = await window.callbackDesktop.loginWithX();
        if (result.cancelled) return;
        if (result.error) throw new Error(result.error);
        await connect();
      } finally {
        button.disabled = false;
        button.textContent = 'Log in with X';
      }
    }),
  );
  $('x-sample').addEventListener('click', guard(async () => { apply(await api('x/sample', {})); panel.clear(); }));
  $('x-demo-button').addEventListener('click', guard(connect));
  $('x-forget').addEventListener(
    'click',
    guard(async () => {
      if (!window.callbackDesktop) throw new Error('Only the desktop app remembers a login.');
      await window.callbackDesktop.forgetLogin('x');
      showError('');
      $('x-forget').textContent = 'forgotten';
      setTimeout(() => ($('x-forget').textContent = 'forget my X login'), 2000);
    }),
  );
  $('x-archive-file').addEventListener(
    'change',
    guard(async () => {
      const file = $('x-archive-file').files[0];
      if (!file) return;
      $('x-archive-file').value = '';
      $('x-archive-state').textContent = 'Reading archive…';
      try {
        apply(await api('x/archive', file));
        panel.clear();
      } finally {
        render(getState());
      }
    }),
  );
  $('x-filters').addEventListener(
    'submit',
    guard(async (event) => {
      event.preventDefault();
      const form = new FormData($('x-filters'));
      const list = (name) => form.get(name).split(',').map((w) => w.trim()).filter(Boolean);
      panel.clear();
      flow.show(
        'review',
        ruleSummary({
          days: olderThan(),
          keywords: list('keywords'),
          keep: list('keepKeywords'),
          extra: [
            ['tweets', 'replies', 'retweets'].some((k) => !form.has(k)) &&
              ['tweets', 'replies', 'retweets'].filter((k) => form.has(k)).join(' + '),
            form.get('keepLikes').trim() && `keeping ${form.get('keepLikes').trim()}+ likes`,
          ],
        }),
      );
      apply(
        await api('x/scan', {
          filters: {
            tweets: form.has('tweets'),
            replies: form.has('replies'),
            retweets: form.has('retweets'),
            olderThanDays: olderThan(),
            keepLikes: form.get('keepLikes').trim(),
            keywords: list('keywords'),
            keepKeywords: list('keepKeywords'),
          },
        }),
      );
      $('x-status').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }),
  );

  return {
    render,
    update: panel.update,
    disconnect: async () => {
      apply(await api('x/disconnect', {}));
      panel.clear();
      flow.show('rules');
    },
  };
}
