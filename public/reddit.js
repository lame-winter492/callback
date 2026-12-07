// Reddit screen. Everything from Reddit goes in through textContent, never as HTML.
import { createFlow, ruleSummary } from './flow.js';

const PAGE = 100;
const CLIENT_KEY = 'callback.redditClientId';

export function initReddit({ $, el, api, guard, confirmAction, dial, AGES, DELAYS, apply, getState, showError }) {
  const olderThan = dial('dial-r-older', AGES, '');
  const delaySeconds = dial('dial-r-delay', DELAYS, 1.2);
  const excluded = new Set();
  let page = 0;
  let shown = null;
  let total = 0;
  let pageKeys = [];

  $('r-client').value = localStorage.getItem(CLIENT_KEY) ?? '';
  let builtIn = false;
  window.callbackDesktop?.redditBuiltIn().then((yes) => {
    builtIn = yes;
  });

  const flow = createFlow({ $, rules: 'r-rules', review: 'r-review', back: 'r-back', summary: 'r-summary' });
  const noun = (n) => `${n.toLocaleString()} item${n === 1 ? '' : 's'}`;

  function renderJob(job) {
    const mine = job?.kind?.startsWith('reddit');
    $('r-status').hidden = !mine;
    if (!mine) return;
    const { progress: p, status, kind } = job;
    const running = status === 'running';
    const removing = kind === 'reddit-delete';
    const verb = removing ? 'Deletion' : 'Preview';
    $('r-status-title').textContent = `${verb}: ${{ running: 'running', done: 'finished', stopped: 'stopped', error: 'failed' }[status]}`;
    $('r-stop').hidden = !running;
    const bar = $('r-bar');
    if (running && !removing) bar.removeAttribute('value');
    else bar.value = status === 'done' ? 1 : p.total ? p.done / p.total : 0;
    const summary = removing
      ? `${p.removed.toLocaleString()} removed of ${p.total.toLocaleString()}, ${p.failed} failed, ${p.skipped} already gone`
      : `${p.found.toLocaleString()} matches, ${p.scanned.toLocaleString()} checked`;
    const extra = job.message || (running ? p.current : '');
    $('r-status-detail').textContent = extra ? `${summary} · ${extra}` : summary;
  }

  /** Called by the app whenever the state changes while Reddit is showing. */
  function render(state) {
    const connected = !!state.reddit;
    $('r-connect').hidden = connected;
    $('r-app').hidden = !connected;
    const desktop = !!window.callbackDesktop && !state.demo;
    $('r-login').hidden = !desktop;
    $('r-demo').hidden = !state.demo;
    $('r-browser-note').hidden = desktop || state.demo;
    if (!connected) return;
    const running = state.job?.status === 'running';
    $('r-preview').disabled = running;
    $('r-delete').disabled = running || total <= excluded.size;
    renderJob(state.job);
  }

  async function update(state, wasRunning) {
    const job = state.job;
    if (job?.kind?.startsWith('reddit') && job.status !== 'running' && (wasRunning || shown !== job.resultId)) {
      await loadResults(job.kind === 'reddit-scan' && shown !== job.resultId);
    }
  }

  function clearResults() {
    shown = null;
    total = 0;
    page = 0;
    excluded.clear();
    $('r-results').hidden = true;
  }

  async function loadResults(fresh) {
    if (fresh) {
      excluded.clear();
      page = 0;
    }
    let data = await api(`reddit/results?offset=${page * PAGE}&limit=${PAGE}`);
    if (!data.items.length && page > 0) {
      page = 0;
      data = await api(`reddit/results?limit=${PAGE}`);
    }
    shown = data.id;
    total = data.total;
    pageKeys = data.items.map((i) => i.key);
    $('r-results').hidden = !data.id;
    $('r-items').replaceChildren(
      ...data.items.map((item) => {
        const box = el('input', { type: 'checkbox', checked: !excluded.has(item.key) });
        box.addEventListener('change', () => {
          if (box.checked) excluded.delete(item.key);
          else excluded.add(item.key);
          renderCounts();
        });
        const body = el('div');
        if (item.title) body.append(el('div', { className: 'text', textContent: item.kind === 'post' ? item.title : `Re: ${item.title}` }));
        if (item.text) body.append(el('small', { textContent: item.text.slice(0, 280) }));
        if (!item.title && !item.text) body.append(el('div', { className: 'text', textContent: '(no text)' }));
        const posted = new Date(item.created);
        return el(
          'label',
          { className: 'row-item' },
          box,
          body,
          el('span', { className: 'where', textContent: `r/${item.subreddit} · ${item.kind}`, title: `r/${item.subreddit}` }),
          el('span', { className: 'when', textContent: posted.toLocaleDateString(), title: posted.toLocaleString() }),
        );
      }),
    );
    if (!data.total) $('r-items').append(el('p', { className: 'hint empty', textContent: 'No matches left' }));
    renderCounts();
  }

  function renderCounts() {
    const selected = total - excluded.size;
    $('r-results-title').textContent = `${noun(total)} found`;
    $('r-delete').textContent = `Delete ${noun(selected)}`;
    $('r-delete-note').textContent = selected === total ? 'Everything found is selected' : `${selected.toLocaleString()} of ${total.toLocaleString()} selected`;
    $('r-delete').disabled = !selected || getState().job?.status === 'running';
    $('r-check-page').checked = pageKeys.every((k) => !excluded.has(k));
    const pages = Math.max(1, Math.ceil(total / PAGE));
    $('r-page-label').textContent = `Page ${page + 1} of ${pages}`;
    $('r-prev').disabled = page === 0;
    $('r-next').disabled = page >= pages - 1;
  }

  const connect = async (token) => {
    apply(await api('reddit/connect', { token }));
    clearResults();
  };

  $('r-login-button').addEventListener(
    'click',
    guard(async () => {
      // An app ID is only used when that section is open; otherwise it is the plain Reddit sign-in.
      const id = $('r-own').open ? $('r-client').value.trim() : '';
      if (id) localStorage.setItem(CLIENT_KEY, id);
      const button = $('r-login-button');
      button.disabled = true;
      button.textContent = 'Waiting for Reddit…';
      try {
        const result = await window.callbackDesktop.loginWithReddit(id);
        if (result.cancelled) return;
        if (result.error) throw new Error(result.error);
        await connect(result.token);
      } finally {
        button.disabled = false;
        button.textContent = 'Log in with Reddit';
      }
    }),
  );

  $('r-demo').addEventListener(
    'submit',
    guard(async (event) => {
      event.preventDefault();
      const token = $('r-token').value;
      $('r-token').value = '';
      await connect(token);
    }),
  );

  $('r-forget').addEventListener(
    'click',
    guard(async () => {
      if (!window.callbackDesktop) throw new Error('Only the desktop app remembers a login.');
      await window.callbackDesktop.forgetLogin('reddit');
      showError('');
      $('r-forget').textContent = 'forgotten';
      setTimeout(() => ($('r-forget').textContent = 'forget my Reddit login'), 2000);
    }),
  );


  $('r-filters').addEventListener(
    'submit',
    guard(async (event) => {
      event.preventDefault();
      const form = new FormData($('r-filters'));
      const list = (name) => form.get(name).split(',').map((w) => w.trim()).filter(Boolean);
      clearResults();
      const days = olderThan();
      flow.show(
        'review',
        ruleSummary({
          days,
          keywords: list('keywords'),
          keep: list('keepKeywords'),
          extra: [!form.has('posts') && 'comments only', !form.has('comments') && 'posts only', list('subreddits').length && `in ${list('subreddits').map((n) => `r/${n.replace(/^\/?r\//, '')}`).join(', ')}`],
        }),
      );
      apply(
        await api('reddit/scan', {
          filters: {
            posts: form.has('posts'),
            comments: form.has('comments'),
            olderThanDays: olderThan(),
            keywords: list('keywords'),
            keepKeywords: list('keepKeywords'),
            subreddits: list('subreddits'),
          },
        }),
      );
      $('r-status').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }),
  );

  $('r-stop').addEventListener(
    'click',
    guard(async () => {
      apply(await api('stop', {}));
      if (getState().job?.kind?.startsWith('reddit')) await loadResults(false);
    }),
  );

  $('r-check-page').addEventListener('change', () => {
    const on = $('r-check-page').checked;
    for (const k of pageKeys) on ? excluded.delete(k) : excluded.add(k);
    for (const box of $('r-items').querySelectorAll('input')) box.checked = on;
    renderCounts();
  });
  $('r-prev').addEventListener('click', guard(async () => { page--; await loadResults(false); }));
  $('r-next').addEventListener('click', guard(async () => { page++; await loadResults(false); }));

  $('r-delete').addEventListener(
    'click',
    guard(async () => {
      const expected = total - excluded.size;
      const archive = $('r-archive').checked;
      const ok = await confirmAction(
        `Delete ${noun(expected)} from Reddit?`,
        `This cannot be undone.${archive ? ' A local archive is saved first.' : ' No archive will be saved.'}`,
        'Delete permanently',
      );
      if (!ok) return;
      apply(
        await api('reddit/delete', {
          resultId: shown,
          expected,
          excluded: [...excluded],
          archive,
          overwrite: $('r-overwrite').value,
          delaySeconds: delaySeconds(),
        }),
      );
      excluded.clear();
      $('r-status').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }),
  );

  return {
    render,
    update,
    disconnect: async () => {
      apply(await api('reddit/disconnect', {}));
      clearResults();
      flow.show('rules');
    },
  };
}
