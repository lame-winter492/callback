// The shared "status, results table, delete" block used by the X and Telegram screens.
// Everything from the platforms goes in through textContent, never as HTML.
const PAGE = 100;

export const statusHtml = (p) => `
  <div class="surface status" id="${p}-status" hidden>
    <div class="split"><strong id="${p}-status-title"></strong><button type="button" id="${p}-stop" class="chip-button danger-text">Stop</button></div>
    <progress id="${p}-bar" max="1"></progress>
    <div class="hint" id="${p}-status-detail"></div>
  </div>`;

export const resultsHtml = (p, { where = 'Where', delayHint = '' } = {}) => `
  <div id="${p}-results" hidden>
    <h2 id="${p}-results-title"></h2>
    <div class="table">
      <div class="table-head">
        <input type="checkbox" id="${p}-check-page" checked aria-label="Select this page">
        <span>Item</span><span>${where}</span><span>Date</span>
      </div>
      <div id="${p}-items" class="table-body"></div>
    </div>
    <div class="pager">
      <button type="button" id="${p}-prev" class="chip-button">Previous</button>
      <span class="hint" id="${p}-page-label"></span>
      <button type="button" id="${p}-next" class="chip-button">Next</button>
    </div>
    <div class="surface">
      <div class="eyebrow">Before deleting</div>
      <label class="dial" id="dial-${p}-delay"><span class="dial-label">Pause between deletions</span><output></output><input type="range" aria-label="Pause between deletions"></label>
      <p class="hint">${delayHint}</p>
    </div>
    <div class="deletebar"><span class="hint" id="${p}-delete-note"></span><button type="button" id="${p}-delete" class="pill danger"></button></div>
  </div>`;

/**
 * @param describe item => { title, sub, where, when }  (when = ms since epoch)
 * @param extra    () => object merged into the delete request
 */
export function createPanel({ $, el, api, guard, confirmAction, dial, DELAYS, apply, getState, prefix: p, noun, describe, warning }) {
  const delaySeconds = dial(`dial-${p}-delay`, DELAYS, 1.5);
  const excluded = new Set();
  let page = 0;
  let shown = null;
  let total = 0;
  let pageKeys = [];
  const count = (n) => `${n.toLocaleString()} ${noun}${n === 1 ? '' : 's'}`;
  const mine = (job) => job?.kind?.startsWith(`${p}-`);

  function renderJob(job) {
    $(`${p}-status`).hidden = !mine(job);
    if (!mine(job)) return;
    const { progress: s, status, kind } = job;
    const running = status === 'running';
    const removing = kind.endsWith('delete');
    $(`${p}-status-title`).textContent =
      `${removing ? 'Deletion' : 'Preview'}: ${{ running: 'running', done: 'finished', stopped: 'stopped', error: 'failed' }[status]}`;
    $(`${p}-stop`).hidden = !running;
    const bar = $(`${p}-bar`);
    if (running && !removing) bar.removeAttribute('value');
    else bar.value = status === 'done' ? 1 : s.total ? s.done / s.total : 0;
    const summary = removing
      ? `${s.removed.toLocaleString()} removed of ${s.total.toLocaleString()}, ${s.failed} failed, ${s.skipped} already gone`
      : `${s.found.toLocaleString()} matches, ${s.scanned.toLocaleString()} checked`;
    const extra = job.message || (running ? s.current : '');
    $(`${p}-status-detail`).textContent = extra ? `${summary} · ${extra}` : summary;
    const busy = running;
    $(`${p}-delete`).disabled = busy || total <= excluded.size;
  }

  function clear() {
    shown = null;
    total = 0;
    page = 0;
    excluded.clear();
    $(`${p}-results`).hidden = true;
  }

  async function load(fresh) {
    if (fresh) {
      excluded.clear();
      page = 0;
    }
    let data = await api(`${p}/results?offset=${page * PAGE}&limit=${PAGE}`);
    if (!data.items.length && page > 0) {
      page = 0;
      data = await api(`${p}/results?limit=${PAGE}`);
    }
    shown = data.id;
    total = data.total;
    pageKeys = data.items.map((i) => i.key);
    $(`${p}-results`).hidden = !data.id;
    $(`${p}-items`).replaceChildren(
      ...data.items.map((item) => {
        const info = describe(item);
        const box = el('input', { type: 'checkbox', checked: !excluded.has(item.key) });
        box.addEventListener('change', () => {
          if (box.checked) excluded.delete(item.key);
          else excluded.add(item.key);
          renderCounts();
        });
        const body = el('div', {}, el('div', { className: 'text', textContent: info.title || '(no text)' }));
        if (info.sub) body.append(el('small', { textContent: info.sub }));
        const when = new Date(info.when);
        return el(
          'label',
          { className: 'row-item' },
          box,
          body,
          el('span', { className: 'where', textContent: info.where, title: info.where }),
          el('span', { className: 'when', textContent: when.toLocaleDateString(), title: when.toLocaleString() }),
        );
      }),
    );
    if (!data.total) $(`${p}-items`).append(el('p', { className: 'hint empty', textContent: 'No matches left' }));
    renderCounts();
  }

  function renderCounts() {
    const selected = total - excluded.size;
    $(`${p}-results-title`).textContent = `${count(total)} found`;
    $(`${p}-delete`).textContent = `Delete ${count(selected)}`;
    $(`${p}-delete-note`).textContent = selected === total ? 'Everything found is selected' : `${selected.toLocaleString()} of ${total.toLocaleString()} selected`;
    $(`${p}-delete`).disabled = !selected || getState().job?.status === 'running';
    $(`${p}-check-page`).checked = pageKeys.every((k) => !excluded.has(k));
    const pages = Math.max(1, Math.ceil(total / PAGE));
    $(`${p}-page-label`).textContent = `Page ${page + 1} of ${pages}`;
    $(`${p}-prev`).disabled = page === 0;
    $(`${p}-next`).disabled = page >= pages - 1;
  }

  async function update(state, wasRunning) {
    const job = state.job;
    if (mine(job) && job.status !== 'running' && (wasRunning || shown !== job.resultId)) {
      await load(job.kind.endsWith('scan') && shown !== job.resultId);
    }
  }

  $(`${p}-stop`).addEventListener(
    'click',
    guard(async () => {
      apply(await api('stop', {}));
      if (mine(getState().job)) await load(false);
    }),
  );
  $(`${p}-check-page`).addEventListener('change', () => {
    const on = $(`${p}-check-page`).checked;
    for (const k of pageKeys) on ? excluded.delete(k) : excluded.add(k);
    for (const box of $(`${p}-items`).querySelectorAll('input')) box.checked = on;
    renderCounts();
  });
  $(`${p}-prev`).addEventListener('click', guard(async () => { page--; await load(false); }));
  $(`${p}-next`).addEventListener('click', guard(async () => { page++; await load(false); }));
  $(`${p}-delete`).addEventListener(
    'click',
    guard(async () => {
      const expected = total - excluded.size;
      const ok = await confirmAction(`Delete ${count(expected)}?`, warning, 'Delete permanently');
      if (!ok) return;
      apply(await api(`${p}/delete`, { resultId: shown, expected, excluded: [...excluded], delaySeconds: delaySeconds() }));
      excluded.clear();
      $(`${p}-status`).scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }),
  );

  return { renderJob, update, clear, load, hasResults: () => shown !== null };
}
