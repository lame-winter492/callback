// UI. All Discord- and Reddit-supplied text goes in through textContent, never as HTML.
import { createFlow, ruleSummary } from './flow.js';
import { initReddit } from './reddit.js';
import { initTelegram } from './telegram.js';
import { initX } from './x.js';

const key = document.querySelector('meta[name=session-key]').content;
const $ = (id) => document.getElementById(id);
const TYPES = ['text', 'image', 'video', 'sound', 'file', 'link', 'embed', 'sticker'];
const VIEWS = { cleanup: 'Cleanup', chats: 'Chats', auto: 'Disappearing mode', activity: 'Activity' };
const PAGE = 100;

let state = { user: null, reddit: null, x: {}, telegram: {}, job: null };
let platform = null; // null = the picker is showing
let targets = { guilds: [], dms: [] };
let tab = 'servers';
let page = 0;
let shownResult = null;
let resultTotal = 0;
let resultMode = 'messages';
let pageKeys = [];
let pollTimer = null;
const excluded = new Set();
const channelCache = new Map();
const expanded = new Set();
// Selection per tab: key -> target. Switching tabs never mixes live and imported items.
const selection = { servers: new Map(), dms: new Map(), package: new Map() };

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function icon(name, className = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.setAttribute('class', className);
  svg.append(use);
  return svg;
}

async function api(path, body) {
  const isFile = body instanceof Blob;
  const res = await fetch(`/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'X-Callback-Key': key,
      ...(body !== undefined && !isFile ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined || isFile ? body : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

function showError(message) {
  $('error').textContent = message || '';
  $('error').hidden = !message;
}

/** Runs an async handler and reports failures in the error bar. */
const guard = (handler) => async (event) => {
  try {
    showError('');
    await handler(event);
  } catch (error) {
    showError(error.message);
  }
};

function confirmAction(title, text, action) {
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-ok').textContent = action;
  const dialog = $('confirm');
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
  });
}

// ---------- dials (slider bars) ----------

const AGES = [
  ['', 'Any'], [1, '1 day'], [3, '3 days'], [7, '1 week'], [14, '2 weeks'], [30, '1 month'], [90, '3 months'],
  [180, '6 months'], [365, '1 year'], [730, '2 years'], [1095, '3 years'], [1825, '5 years'],
];
const KEEP = AGES.slice(1);
const DELAYS = [0.5, 0.8, 1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 8, 10].map((s) => [s, `${s.toFixed(1)} s`]);

/** A slider over a fixed list of [value, label] steps. Returns a getter for the value. */
function dial(id, steps, start) {
  const root = $(id);
  const input = root.querySelector('input');
  const output = root.querySelector('output');
  Object.assign(input, { min: 0, max: steps.length - 1, step: 1 });
  input.value = Math.max(0, steps.findIndex(([value]) => value === start));
  const paint = () => {
    const index = Number(input.value);
    output.textContent = steps[index][1];
    input.setAttribute('aria-valuetext', steps[index][1]);
    root.style.setProperty('--p', `${(index / (steps.length - 1)) * 100}%`);
  };
  input.addEventListener('input', paint);
  paint();
  return () => steps[Number(input.value)][0];
}

const olderThan = dial('dial-older', AGES, '');
const newerThan = dial('dial-newer', AGES, '');
const delaySeconds = dial('dial-delay', DELAYS, 1.2);
const keepDays = dial('dial-keep', KEEP, 30);
const discordFlow = createFlow({ $, rules: 'rules-mode', review: 'review-mode', back: 'back-to-rules', summary: 'rules-summary' });

// ---------- motion ----------

const EASE = 'cubic-bezier(.22, 1, .36, 1)';

/** Web Animations wrapper that never hangs a hidden window. */
function animate(node, frames, duration, options = {}) {
  const animation = node.animate(frames, { duration, easing: EASE, ...options });
  return Promise.race([animation.finished, new Promise((resolve) => setTimeout(resolve, duration + 80))]);
}

/** Counts a number up to its value. */
function countUp(node, to, format) {
  node.textContent = format(to);
  if (document.visibilityState !== 'visible' || to < 2) return;
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / 600);
    node.textContent = format(Math.round(to * (1 - (1 - t) ** 3)));
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---------- views ----------

function showView(name) {
  for (const button of $('rail').children) button.classList.toggle('active', button.dataset.view === name);
  for (const view of document.querySelectorAll('.view')) view.hidden = view.dataset.view !== name;
  if ($('view-title').textContent !== VIEWS[name]) {
    $('view-title').textContent = VIEWS[name];
    animate($('view-title'), [{ opacity: 0, translate: '0 8px' }, { opacity: 1, translate: '0 0' }], 300);
  }
}

// ---------- source tree ----------

const openedDms = new Map(); // friend user id -> DM channel id, so a friend is only opened once
async function dmFor(userId) {
  if (!openedDms.has(userId)) openedDms.set(userId, (await api('dm/open', { userId })).id);
  return openedDms.get(userId);
}

async function toggle(targetKey, target, on) {
  // A friend with no DM yet: Discord opens the conversation only now, because you picked them.
  if (on && target.userId && !target.channelId) {
    try {
      target = { channelId: await dmFor(target.userId), name: target.name };
    } catch (error) {
      showError(error.message);
      return syncSelection();
    }
  }
  if (on) selection[tab].set(targetKey, target);
  else selection[tab].delete(targetKey);
  syncSelection();
}

/** Updates the existing rows in place, so their transitions can play. */
function syncSelection() {
  for (const box of $('list').querySelectorAll('input[data-key]')) {
    const on = selection[tab].has(box.dataset.key);
    box.checked = on;
    box.closest('.node').classList.toggle('selected', on);
    const [guildId, channelId] = box.dataset.key.split('/');
    if (channelId) box.disabled = selection[tab].has(guildId);
  }
  renderSummary();
}

function renderSummary() {
  const chosen = selectedTargets();
  const badge = $('selected-count');
  if (badge.textContent !== String(chosen.length)) {
    badge.textContent = chosen.length;
    animate(badge, [{ scale: 1 }, { scale: 1.3 }, { scale: 1 }], 350);
  }
  $('view-sub').textContent = chosen.length ? chosen.map((t) => t.name).join(', ') : 'Pick sources on the left';
  $('auto-start').disabled = tab === 'package' || !chosen.length;
}

/** A round profile picture; falls back to the plain icon if there is none or it fails to load. */
function picture(src, kind) {
  const fallback = icon(kind, 'icon');
  if (!src) return fallback;
  const img = el('img', { className: 'pfp', src, alt: '', loading: 'lazy' });
  img.addEventListener('error', () => img.replaceWith(fallback), { once: true });
  return img;
}

function treeNode(targetKey, target, label, { kind, count, twist, disabled, image, chat } = {}) {
  const checked = selection[tab].has(targetKey);
  const box = el('input', { type: 'checkbox', checked, disabled: !!disabled });
  box.dataset.key = targetKey;
  box.addEventListener('change', () => toggle(targetKey, target, box.checked));
  const line = el(
    'label',
    {},
    box,
    kind === 'hash' ? icon(kind, 'icon line') : picture(image, kind),
    el('span', { className: 'name', textContent: label, title: label }),
    icon('check', 'tick'),
  );
  if (count !== undefined) line.append(el('span', { className: 'count-badge', textContent: count.toLocaleString() }));
  const row = el('div', { className: checked ? 'node selected' : 'node' }, line);
  if (twist) row.prepend(twist);
  if (chat) {
    const open = el('button', { type: 'button', className: 'peek', title: 'Open chat to read it' }, icon('chat'));
    open.addEventListener('click', guard(async () => openChat(chat.userId ? await dmFor(chat.userId) : chat.id, chat.title, chat.image)));
    row.append(open);
  }
  return row;
}

function listEntries() {
  const query = $('search').value.trim().toLowerCase();
  const filter = (list) => list.filter((x) => x.name.toLowerCase().includes(query));
  if (tab === 'servers') {
    return filter(targets.guilds).map((g) => ({ ...g, key: g.id, target: { guildId: g.id, name: g.name } }));
  }
  if (tab === 'dms') {
    const sorts = {
      recent: (a, b) => b.last - a.last,
      oldest: (a, b) => (a.opened || Infinity) - (b.opened || Infinity),
      newest: (a, b) => b.opened - a.opened,
      // Friends first, longest-standing at the top; people you never added go last.
      friends: (a, b) => (a.friendSince || Infinity) - (b.friendSince || Infinity) || a.opened - b.opened,
      name: (a, b) => a.name.localeCompare(b.name),
    };
    const sort = sorts[$('dm-sort').value] ?? sorts.recent;
    return filter(targets.dms)
      .slice()
      .sort(sort)
      .map((d) => ({ ...d, key: d.id, target: d.userId ? { userId: d.userId, name: d.name } : { channelId: d.id, name: d.name } }));
  }
  return filter(state.package ?? []).map((c) => ({ ...c, key: c.id, target: { channelId: c.id, name: c.name } }));
}

// Forum posts are threads: only a whole-server search reaches them.
const textChannels = (guildId) => channelCache.get(guildId)?.filter((c) => !c.forum);

function buildBranch(item, channels) {
  const whole = selection.servers.has(item.id);
  const branch = el('div', { className: 'branch' });
  for (const channel of channels) {
    branch.append(
      treeNode(
        `${item.id}/${channel.id}`,
        { guildId: item.id, channelId: channel.id, name: `${item.name} #${channel.name}` },
        channel.name,
        { kind: 'hash', disabled: whole, chat: { id: channel.id, title: `${item.name} · #${channel.name}`, image: item.image } },
      ),
    );
  }
  return branch;
}

/** Fades the row contents of a branch without touching the connector lines drawn by the rows themselves. */
function fade(branch, [from, to], duration) {
  for (const label of branch.querySelectorAll('.node > label')) {
    label.animate([{ opacity: from }, { opacity: to }], { duration, easing: EASE, fill: 'forwards' });
  }
}

/** Opens or closes a server's channel list without redrawing the tree. */
async function toggleBranch(item, twist) {
  const row = twist.closest('.node');
  if (expanded.has(item.id)) {
    expanded.delete(item.id);
    twist.classList.remove('open');
    twist.setAttribute('aria-expanded', 'false');
    const branch = row.nextElementSibling;
    if (!branch?.classList.contains('branch')) return;
    // Only the height and the labels animate: the tree lines belong to the rows and stay solid.
    const full = { height: `${branch.scrollHeight}px` };
    fade(branch, [1, 0], 200);
    await animate(branch, [full, { height: '0px' }], 260, { fill: 'forwards' });
    branch.remove();
    return;
  }
  if (!channelCache.has(item.id)) channelCache.set(item.id, await api(`channels?guild=${item.id}`));
  if (expanded.has(item.id)) return; // a second click got here first
  expanded.add(item.id);
  twist.classList.add('open');
  twist.setAttribute('aria-expanded', 'true');
  const channels = textChannels(item.id);
  const label = row.querySelector('label');
  if (!label.querySelector('.count-badge')) {
    label.append(el('span', { className: 'count-badge', textContent: channels.length.toLocaleString() }));
  }
  const branch = buildBranch(item, channels);
  row.after(branch);
  fade(branch, [0, 1], 300);
  await animate(branch, [{ height: '0px' }, { height: `${branch.scrollHeight}px` }], 300);
}

/** @param enter play the rows' entrance (new tab or first load, not on every keystroke) */
function renderList({ enter = false } = {}) {
  const list = $('list');
  const scroll = list.scrollTop;
  const focused = document.activeElement?.dataset?.key;
  list.classList.toggle('enter', enter);
  list.replaceChildren();

  for (const item of listEntries()) {
    if (tab === 'dms') {
      list.append(
        treeNode(item.key, item.target, item.group ? `${item.name} (group)` : item.noChat ? `${item.name} (no chat yet)` : item.name, { kind: 'user', image: item.image, chat: { id: item.id, userId: item.userId, title: item.name, image: item.image } }),
      );
      continue;
    }
    if (tab === 'package') {
      list.append(treeNode(item.key, item.target, item.name, { kind: 'box', count: item.count }));
      continue;
    }

    const open = expanded.has(item.id);
    const twist = el('button', { className: open ? 'twist open' : 'twist', title: 'Choose channels' }, icon('chevron'));
    twist.setAttribute('aria-expanded', String(open));
    twist.addEventListener('click', guard(() => toggleBranch(item, twist)));
    const channels = textChannels(item.id);
    list.append(treeNode(item.key, item.target, item.name, { kind: 'folder', twist, count: channels?.length, image: item.image }));
    if (open && channels) list.append(buildBranch(item, channels));
  }

  if (!list.childElementCount) {
    const empty = tab === 'package' && !state.package ? 'No package imported yet.' : 'Nothing here';
    list.append(el('p', { className: 'hint', textContent: empty }));
  }
  [...list.children].forEach((row, i) => row.style.setProperty('--i', Math.min(i, 12)));
  list.scrollTop = scroll;
  if (focused) list.querySelector(`[data-key="${focused}"]`)?.focus();

  $('add-channel').hidden = tab !== 'dms';
  $('dm-sort').hidden = tab !== 'dms';
  $('package-upload').hidden = tab !== 'package';
  renderSummary();
}

/** Selected targets, without channels already covered by their whole server. */
function selectedTargets() {
  return [...selection[tab].values()].filter(
    (t) => !(t.guildId && t.channelId && selection[tab].has(t.guildId)),
  );
}


// ---------- chat viewer (read-only) ----------

const chatState = { id: null, title: '', messages: [], more: false, onlyMine: false, loading: false };

const initial = (name) => (String(name).trim()[0] ?? '?').toUpperCase();
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();

function avatarNode(author) {
  if (author.image) {
    const img = el('img', { className: 'chat-avatar', src: author.image, alt: '', loading: 'lazy' });
    img.addEventListener('error', () => img.replaceWith(el('span', { className: 'chat-avatar', textContent: initial(author.name) })), { once: true });
    return img;
  }
  return el('span', { className: 'chat-avatar', textContent: initial(author.name) });
}

function messageNode(m, previous) {
  const stacked = previous && previous.author.id === m.author.id && !m.system && sameDay(previous.time, m.time) && m.time - previous.time < 7 * 60_000;
  const time = new Date(m.time);
  const body = el('div', { className: 'chat-body' });
  if (!stacked && !m.system) {
    body.append(
      el(
        'div',
        { className: 'chat-head' },
        el('b', { className: m.mine ? 'mine' : '', textContent: m.mine ? `${state.user?.name ?? m.author.name} (you)` : m.author.name }),
        el('time', { textContent: time.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) }),
      ),
    );
  }
  if (m.replyTo) body.append(el('div', { className: 'chat-reply', textContent: `↳ replying to ${m.replyTo}` }));
  if (m.system) body.append(el('div', { className: 'chat-system', textContent: 'System message' }));
  if (m.content) body.append(el('div', { className: 'chat-text', textContent: m.content }));
  if (m.edited) body.lastChild?.append(el('small', { className: 'chat-edited', textContent: ' (edited)' }));
  for (const a of m.attachments) {
    if (a.image) {
      const img = el('img', { className: 'chat-image', src: a.image, alt: a.name, loading: 'lazy' });
      img.addEventListener('error', () => img.replaceWith(el('span', { className: 'chat-file', textContent: a.name })), { once: true });
      body.append(img);
    } else body.append(el('span', { className: 'chat-file', textContent: a.name }));
  }
  if (m.embeds) body.append(el('span', { className: 'chat-file', textContent: `${m.embeds} embed${m.embeds > 1 ? 's' : ''}` }));
  if (m.reactions.length) {
    body.append(
      el('div', { className: 'chat-reactions' }, ...m.reactions.map((r) => el('span', { className: r.me ? 'on' : '', textContent: `${r.emoji || '?'} ${r.count}` }))),
    );
  }
  const row = el('div', { className: `chat-msg${stacked ? ' stacked' : ''}${m.mine ? ' mine' : ''}` });
  row.append(stacked ? el('span', { className: 'chat-gutter', title: time.toLocaleString(), textContent: time.toLocaleTimeString([], { timeStyle: 'short' }) }) : avatarNode(m.author), body);
  return row;
}

function renderChat() {
  const log = $('chat-log');
  const list = chatState.onlyMine ? chatState.messages.filter((m) => m.mine) : chatState.messages;
  log.replaceChildren();
  $('chat-empty').hidden = !!chatState.id;
  $('chat-pane').hidden = !chatState.id;
  if (!chatState.id) return;
  $('chat-title').textContent = chatState.title;
  $('chat-more').hidden = !chatState.more;
  const mineCount = chatState.messages.filter((m) => m.mine).length;
  $('chat-count').textContent = `${mineCount.toLocaleString()} of your messages in ${chatState.messages.length.toLocaleString()} loaded`;
  let previous = null;
  for (const m of list) {
    if (!previous || !sameDay(previous.time, m.time)) {
      log.append(el('div', { className: 'chat-day', textContent: new Date(m.time).toLocaleDateString([], { dateStyle: 'full' }) }));
      previous = null;
    }
    log.append(messageNode(m, previous));
    previous = m;
  }
  if (!list.length) log.append(el('p', { className: 'hint', textContent: chatState.onlyMine ? 'None of your messages in what is loaded yet. Load older ones.' : 'No messages' }));
}

async function loadChatPage() {
  if (chatState.loading || !chatState.id) return;
  chatState.loading = true;
  $('chat-more').disabled = true;
  const id = chatState.id;
  try {
    const before = chatState.messages[0]?.id ?? '';
    const data = await api(`chat?channel=${id}${before ? `&before=${before}` : ''}`);
    if (chatState.id !== id) return;
    const log = $('chat-log');
    const fromBottom = log.scrollHeight - log.scrollTop;
    chatState.messages = [...data.messages, ...chatState.messages];
    chatState.more = data.more;
    renderChat();
    // Keep the view where it was when older messages are added above.
    log.scrollTop = before ? log.scrollHeight - fromBottom : log.scrollHeight;
  } catch (error) {
    showError(error.message);
  } finally {
    chatState.loading = false;
    $('chat-more').disabled = false;
  }
}

async function openChat(id, title, image) {
  Object.assign(chatState, { id, title, messages: [], more: false });
  showView('chats');
  renderChat();
  await loadChatPage();
}

$('chat-more').addEventListener('click', guard(loadChatPage));
$('chat-mine').addEventListener('change', (e) => {
  chatState.onlyMine = e.target.checked;
  renderChat();
  $('chat-log').scrollTop = $('chat-log').scrollHeight;
});


// ---------- custom dropdowns ----------
// Every <select> is replaced by a styled button + list. The real select stays (hidden) as the source of truth,
// so existing code keeps reading `.value` and listening for `change`.

function enhanceSelect(select) {
  const wrap = el('div', { className: 'dd' });
  const button = el('button', { type: 'button', className: 'dd-button' });
  button.setAttribute('aria-haspopup', 'listbox');
  button.setAttribute('aria-expanded', 'false');
  if (select.getAttribute('aria-label')) button.setAttribute('aria-label', select.getAttribute('aria-label'));
  const label = el('span', { className: 'dd-label' });
  button.append(label, icon('chevron', 'dd-chevron'));
  const menu = el('ul', { className: 'dd-menu', role: 'listbox', tabIndex: -1 });
  menu.hidden = true;
  wrap.append(button, menu);
  select.after(wrap);
  select.classList.add('dd-native');
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');

  let active = -1;
  const options = () => [...select.options];
  const sync = () => {
    label.textContent = select.selectedOptions[0]?.textContent ?? '';
    menu.replaceChildren(
      ...options().map((option, i) => {
        const item = el('li', { className: 'dd-item', role: 'option', textContent: option.textContent });
        item.setAttribute('aria-selected', String(option.selected));
        item.addEventListener('mousedown', (e) => e.preventDefault());
        item.addEventListener('click', () => choose(i));
        item.addEventListener('mousemove', () => highlight(i));
        return item;
      }),
    );
  };
  const highlight = (i) => {
    active = Math.max(0, Math.min(options().length - 1, i));
    [...menu.children].forEach((item, n) => item.classList.toggle('active', n === active));
    menu.children[active]?.scrollIntoView({ block: 'nearest' });
  };
  const place = () => {
    const box = button.getBoundingClientRect();
    const below = innerHeight - box.bottom;
    const height = Math.min(menu.scrollHeight, 280);
    menu.style.minWidth = `${Math.max(box.width, 150)}px`;
    menu.style.left = `${Math.min(box.left, innerWidth - Math.max(box.width, 150) - 8)}px`;
    if (below < height + 12 && box.top > below) menu.style.cssText += `;top:auto;bottom:${innerHeight - box.top + 6}px`;
    else menu.style.cssText += `;bottom:auto;top:${box.bottom + 6}px`;
    menu.style.maxHeight = `${Math.max(120, Math.max(below, box.top) - 20)}px`;
  };
  const close = () => {
    if (menu.hidden) return;
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    removeEventListener('resize', close);
  };
  const outside = (e) => { if (!wrap.contains(e.target)) close(); };
  const open = () => {
    sync();
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    place();
    highlight(select.selectedIndex);
    animate(menu, [{ opacity: 0, translate: '0 -6px', scale: '.97' }, { opacity: 1, translate: '0 0', scale: '1' }], 180);
    document.addEventListener('pointerdown', outside, true);
    addEventListener('resize', close);
  };
  const choose = (i) => {
    close();
    button.focus();
    if (select.selectedIndex === i) return;
    select.selectedIndex = i;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    sync();
  };

  button.addEventListener('click', () => (menu.hidden ? open() : close()));
  button.addEventListener('keydown', (e) => {
    const isOpen = !menu.hidden;
    if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault();
      if (!isOpen) return open();
      highlight(active + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (isOpen) choose(active);
      else open();
    } else if (e.key === 'Escape' && isOpen) {
      e.preventDefault();
      close();
    } else if (e.key === 'Tab') close();
  });

  // Follow the native select: its `hidden` flag (set by the app) and any value set from code.
  const follow = () => { wrap.hidden = select.hidden; };
  new MutationObserver(follow).observe(select, { attributes: true, attributeFilter: ['hidden'] });
  select.addEventListener('change', sync);
  follow();
  sync();
}

document.querySelectorAll('select').forEach(enhanceSelect);

// ---------- state + job ----------

async function loadTargets() {
  targets = await api('targets');
  renderList({ enter: true });
}

/** Who is connected on each platform: the tabs, the account chip and the start screen all read this. */
const accountOf = (name) =>
  ({
    discord: state.user && { label: state.user.name, avatar: state.user.avatar && `https://cdn.discordapp.com/avatars/${state.user.id}/${state.user.avatar}.png?size=64` },
    reddit: state.reddit && { label: `u/${state.reddit.name}` },
    x: state.x?.user && { label: `@${state.x.user.name}` },
    telegram: state.telegram?.user && { label: state.telegram.user.name },
  })[name] || null;

function renderChrome() {
  $('platform-tabs').hidden = !platform;
  for (const tabButton of $('platform-tabs').children) {
    const name = tabButton.dataset.platform;
    tabButton.classList.toggle('active', name === platform);
    tabButton.classList.toggle('connected', !!accountOf(name));
  }
  for (const sub of document.querySelectorAll('[data-sub]')) {
    const account = accountOf(sub.dataset.sub);
    sub.textContent = account ? `Connected as ${account.label}` : sub.dataset.default;
    sub.classList.toggle('on', !!account);
  }
  const mine = platform && accountOf(platform);
  $('account').hidden = !mine;
  if (!mine) return;
  $('account-name').textContent = mine.label;
  $('avatar').hidden = !mine.avatar;
  if (mine.avatar) $('avatar').src = mine.avatar;
}

function renderState() {
  const { user, job, auto, demo } = state;
  const discord = platform === 'discord';
  $('picker').hidden = !!platform;
  for (const name of ['reddit', 'x', 'telegram']) $(name).hidden = platform !== name;
  $('connect').hidden = !discord || !!user;
  $('app').hidden = !discord || !user;
  $('demo-badge').hidden = !demo;
  renderChrome();
  if (platform && platform !== 'discord') modules[platform].render(state);
  const canLogin = !!window.callbackDesktop && !demo;
  $('login-discord').hidden = !canLogin;
  $('login-discord-hint').hidden = !canLogin;
  $('demo-connect').hidden = !demo;
  $('discord-browser-note').hidden = canLogin || demo;
  if (!user || !discord) return;


  const running = job?.status === 'running';
  $('preview').disabled = running;
  $('delete').disabled = running || resultTotal <= excluded.size;
  $('status').hidden = !job;
  renderJob(job);

  $('auto-off').hidden = !!auto;
  $('auto-on').hidden = !auto;
  $('auto-dot').hidden = !auto;
  if (auto) {
    const next = auto.nextRun ? new Date(auto.nextRun).toLocaleString() : 'now';
    $('auto-summary').textContent =
      `On: keeping ${auto.keepDays} days in ${auto.targets.join(', ')}. ${auto.total} deleted so far. Next run: ${next}.`;
  }
}

function renderLog(lines) {
  const rows = lines.map((l) =>
    el(
      'div',
      { className: 'row-item log-row' },
      el('span', { className: 'when', textContent: new Date(l.time).toLocaleTimeString() }),
      el('span', { textContent: l.line }),
    ),
  );
  $('log').replaceChildren(...(rows.length ? rows.reverse() : [el('p', { className: 'hint empty', textContent: 'Nothing to report' })]));
}

function renderJob(job) {
  renderLog(job?.log ?? []);
  if (!job) return;
  const { progress: p, status, kind } = job;
  const running = status === 'running';
  const removing = kind === 'delete' || (kind === 'auto' && p.removed + p.failed + p.skipped > 0);

  const verb = { scan: 'Preview', delete: 'Deletion', auto: 'Disappearing mode' }[kind];
  $('status-title').textContent = `${verb}: ${{ running: 'running', done: 'finished', stopped: 'stopped', error: 'failed' }[status]}`;
  $('stop').hidden = !running;

  const bar = $('bar');
  if (running && !removing) bar.removeAttribute('value');
  else bar.value = status === 'done' ? 1 : p.total ? p.done / p.total : 0;

  const summary = removing
    ? `${p.removed.toLocaleString()} removed of ${p.total.toLocaleString()}, ${p.failed} failed, ${p.skipped} skipped`
    : `${p.found.toLocaleString()} matches${p.scanned ? `, ${p.scanned.toLocaleString()} checked` : ''}`;
  const extra = job.message || (running ? p.current : '');
  $('status-detail').textContent = extra ? `${summary} · ${extra}` : summary;
}

async function refresh() {
  const wasRunning = state.job?.status === 'running';
  state = await api('state');
  renderState();
  if (platform && platform !== 'discord') return modules[platform].update(state, wasRunning);
  const job = state.job;
  if (platform !== 'discord') return;
  // Show the preview once the scan settles, and update it after a deletion.
  if (job && job.status !== 'running' && job.kind !== 'auto' && (wasRunning || shownResult !== job.resultId)) {
    await loadResults(job.kind === 'scan' && shownResult !== job.resultId);
  }
}

function poll() {
  clearTimeout(pollTimer);
  const delay = state.job?.status === 'running' ? 600 : 5000;
  pollTimer = setTimeout(async () => {
    try {
      if (platform) await refresh();
    } catch (error) {
      showError(`Lost contact with Callback: ${error.message}`);
    }
    poll();
  }, delay);
}

function apply(next) {
  state = next;
  renderState();
  poll();
}

// ---------- results ----------

function clearResults() {
  shownResult = null;
  excluded.clear();
  page = 0;
  resultTotal = 0;
  $('results').hidden = true;
}

async function loadResults(fresh) {
  if (fresh) {
    excluded.clear();
    page = 0;
  }
  let data = await api(`results?offset=${page * PAGE}&limit=${PAGE}`);
  if (!data.items.length && page > 0) {
    page = 0;
    data = await api(`results?limit=${PAGE}`);
  }
  shownResult = data.id;
  resultTotal = data.total;
  resultMode = data.mode;
  pageKeys = data.items.map((i) => i.key);
  $('results').hidden = !data.id;

  $('items').replaceChildren(
    ...data.items.map((item) => {
      const box = el('input', { type: 'checkbox', checked: !excluded.has(item.key) });
      box.addEventListener('change', () => {
        if (box.checked) excluded.delete(item.key);
        else excluded.add(item.key);
        renderCounts();
      });
      const body = el('div');
      if (item.emojiName) body.append(el('div', { textContent: `Your reaction ${item.emojiName} on:` }));
      body.append(el('div', { className: 'text', textContent: item.content || '(no text)' }));
      if (item.attachments.length) {
        body.append(el('small', { textContent: `Files: ${item.attachments.map((a) => a.filename).join(', ')}` }));
      }
      const sent = new Date(item.timestamp);
      return el(
        'label',
        { className: 'row-item' },
        box,
        body,
        el('span', { className: 'where', textContent: item.where, title: item.where }),
        el('span', { className: 'when', textContent: sent.toLocaleDateString(), title: sent.toLocaleString() }),
      );
    }),
  );
  if (!data.total) $('items').append(el('p', { className: 'hint empty', textContent: 'No matches left' }));
  renderCounts();
  if (fresh) countUp($('results-title'), resultTotal, foundLabel);
}

const foundLabel = (n) =>
  `${n.toLocaleString()} ${resultMode === 'reactions' ? 'reaction' : 'message'}${n === 1 ? '' : 's'} found`;

function renderCounts() {
  const selected = resultTotal - excluded.size;
  const noun = resultMode === 'reactions' ? 'reaction' : 'message';
  const plural = (n) => `${n.toLocaleString()} ${noun}${n === 1 ? '' : 's'}`;
  $('results-title').textContent = foundLabel(resultTotal);
  $('delete').textContent = `Delete ${plural(selected)}`;
  $('delete-note').textContent = selected === resultTotal ? 'Everything found is selected' : `${selected.toLocaleString()} of ${resultTotal.toLocaleString()} selected`;
  $('delete').disabled = !selected || state.job?.status === 'running';
  $('check-page').checked = pageKeys.every((k) => !excluded.has(k));
  const pages = Math.max(1, Math.ceil(resultTotal / PAGE));
  $('page-label').textContent = `Page ${page + 1} of ${pages}`;
  $('prev').disabled = page === 0;
  $('next').disabled = page >= pages - 1;
  $('overwrite-row').hidden = resultMode === 'reactions';
}

// ---------- events ----------

async function connectDiscord(token) {
  apply(await api('connect', { token }));
  showView('cleanup');
  discordFlow.show('rules');
  await loadTargets();
}

function requireAccept() {
  if (!$('accept').checked) throw new Error('Tick the box to confirm you understand the risk first.');
}

$('login-discord').addEventListener(
  'click',
  guard(async () => {
    requireAccept();
    const button = $('login-discord');
    button.disabled = true;
    button.textContent = 'Waiting for Discord…';
    try {
      const result = await window.callbackDesktop.loginWithDiscord();
      if (result.cancelled) return;
      if (result.error) throw new Error(result.error);
      await connectDiscord(result.token);
    } finally {
      button.disabled = false;
      button.textContent = 'Log in with Discord';
    }
  }),
);

$('demo-connect').addEventListener(
  'click',
  guard(async () => {
    requireAccept();
    await connectDiscord('demo-token');
  }),
);

$('connect-form').addEventListener('submit', (event) => event.preventDefault());

async function disconnectDiscord() {
  apply(await api('disconnect', {}));
  for (const map of Object.values(selection)) map.clear();
  channelCache.clear();
  expanded.clear();
  clearResults();
  discordFlow.show('rules');
  $('accept').checked = false;
}

$('disconnect').addEventListener(
  'click',
  guard(async () => {
    if (platform === 'discord') await disconnectDiscord();
    else if (platform) await modules[platform].disconnect();
  }),
);

$('rail').addEventListener('click', (event) => {
  const view = event.target.closest('button')?.dataset.view;
  if (view) showView(view);
});

$('tabs').addEventListener('click', (event) => {
  const next = event.target.dataset.tab;
  if (!next) return;
  tab = next;
  for (const button of $('tabs').children) button.classList.toggle('active', button.dataset.tab === tab);
  renderList({ enter: true });
});

document.addEventListener('keydown', (event) => {
  if (event.key !== '/' || $('app').hidden || event.target.matches('input:not([type=checkbox]):not([type=radio])')) return;
  event.preventDefault();
  $('search').focus();
});

$('search').addEventListener('input', renderList);
$('dm-sort').addEventListener('change', () => renderList({ enter: true }));
$('select-all').addEventListener('click', () => {
  // "Select all" never opens new DMs: friends with no chat yet must be picked one by one.
  for (const item of listEntries()) if (!item.target.userId || openedDms.has(item.target.userId)) selection[tab].set(item.key, item.target);
  syncSelection();
});
$('select-none').addEventListener('click', () => {
  selection[tab].clear();
  syncSelection();
});

$('channel-add').addEventListener(
  'click',
  guard(async () => {
    const id = $('channel-id').value.trim();
    if (!/^\d{15,22}$/.test(id)) throw new Error('A channel ID is a 15 to 22 digit number.');
    const name = `DM ${id}`;
    if (!targets.dms.some((d) => d.id === id)) targets.dms.unshift({ id, name });
    selection.dms.set(id, { channelId: id, name });
    $('channel-id').value = '';
    renderList();
  }),
);

$('package-file').addEventListener(
  'change',
  guard(async () => {
    const file = $('package-file').files[0];
    if (!file) return;
    $('package-file').value = '';
    $('list').replaceChildren(el('p', { className: 'hint', textContent: 'Reading package…' }));
    try {
      apply(await api('package', file));
      selection.package.clear();
    } finally {
      renderList();
    }
  }),
);

$('types').append(
  ...TYPES.map((type) =>
    el('label', {}, el('input', { type: 'checkbox', name: 'types', value: type }), el('span', { textContent: type })),
  ),
);

$('filters').addEventListener(
  'submit',
  guard(async (event) => {
    event.preventDefault();
    const form = new FormData($('filters'));
    const list = (name) => form.get(name).split(',').map((w) => w.trim()).filter(Boolean);
    const filters = {
      after: form.get('after'),
      before: form.get('before'),
      olderThanDays: olderThan(),
      newerThanDays: newerThan(),
      keywords: list('keywords'),
      keepKeywords: list('keepKeywords'),
      types: form.getAll('types'),
      wholeWord: form.has('wholeWord'),
      skipPinned: form.has('skipPinned'),
    };
    const fromPackage = tab === 'package';
    const chosen = selectedTargets();
    clearResults();
    discordFlow.show(
      'review',
      ruleSummary({
        days: olderThan(),
        keywords: list('keywords'),
        keep: list('keepKeywords'),
        extra: [
          form.get('mode') === 'reactions' ? 'reactions' : 'messages',
          chosen.length <= 2 ? `in ${chosen.map((t) => t.name).join(', ')}` : `in ${chosen.length} places`,
          form.getAll('types').length && form.getAll('types').join(' + '),
        ],
      }),
    );
    apply(
      await api('scan', {
        mode: form.get('mode'),
        source: fromPackage ? 'package' : 'live',
        targets: fromPackage ? undefined : chosen,
        channelIds: fromPackage ? chosen.map((t) => t.channelId) : undefined,
        deep: form.has('deep'),
        filters,
      }),
    );
    $('status').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    // A package scan can finish before the first poll.
    await refresh();
  }),
);

$('stop').addEventListener(
  'click',
  guard(async () => {
    apply(await api('stop', {}));
    if (state.job && state.job.kind !== 'auto') await loadResults(false);
  }),
);

$('check-page').addEventListener('change', () => {
  const on = $('check-page').checked;
  for (const k of pageKeys) on ? excluded.delete(k) : excluded.add(k);
  for (const box of $('items').querySelectorAll('input')) box.checked = on;
  renderCounts();
});
$('prev').addEventListener('click', guard(async () => { page--; await loadResults(false); }));
$('next').addEventListener('click', guard(async () => { page++; await loadResults(false); }));
$('archive').addEventListener('change', () => {
  $('archive-files').disabled = !$('archive').checked;
});

$('delete').addEventListener(
  'click',
  guard(async () => {
    const expected = resultTotal - excluded.size;
    const resultId = shownResult;
    const archive = $('archive').checked;
    const ok = await confirmAction(
      `Delete ${expected.toLocaleString()} ${resultMode === 'reactions' ? 'reactions' : 'messages'}?`,
      `This cannot be undone. Deleted DMs disappear for the other person too.${archive ? ' A local archive is saved first.' : ' No archive will be saved.'}`,
      'Delete permanently',
    );
    if (!ok) return;
    apply(
      await api('delete', {
        resultId,
        expected,
        excluded: [...excluded],
        archive,
        archiveFiles: archive && $('archive-files').checked,
        overwrite: $('overwrite').value,
        delaySeconds: delaySeconds(),
      }),
    );
    excluded.clear();
    $('status').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }),
);

$('auto-start').addEventListener(
  'click',
  guard(async () => {
    const chosen = selectedTargets();
    const days = keepDays();
    const ok = await confirmAction(
      'Turn on disappearing mode?',
      `Starting now, your messages older than ${days} days in ${chosen.map((t) => t.name).join(', ')} are deleted without a preview or archive. Pinned messages are kept.`,
      'Turn on and delete',
    );
    if (!ok) return;
    clearResults();
    apply(await api('auto', { targets: chosen, keepDays: days }));
  }),
);
$('auto-stop').addEventListener('click', guard(async () => apply(await api('auto/off', {}))));

// ---------- platforms ----------

const reddit = initReddit({
  $, el, api, guard, confirmAction, dial, AGES, DELAYS, apply, showError,
  getState: () => state,
});

const common = { $, el, api, guard, confirmAction, dial, AGES, DELAYS, apply, showError, getState: () => state };
const modules = { reddit, x: initX(common), telegram: initTelegram(common) };

async function choosePlatform(name) {
  platform = name;
  showError('');
  apply(await api('state'));
  if (name === 'discord' && state.user) {
    if (!targets.guilds.length && !targets.dms.length) await loadTargets();
    await refresh();
  }
  if (name !== 'discord') await refresh();
}

$('picker').addEventListener(
  'click',
  guard(async (event) => {
    const name = event.target.closest('[data-platform]')?.dataset.platform;
    if (name) await choosePlatform(name);
  }),
);

$('home').addEventListener('click', () => {
  platform = null;
  showError('');
  renderState();
});

$('platform-tabs').addEventListener(
  'click',
  guard(async (event) => {
    const name = event.target.closest('[data-platform]')?.dataset.platform;
    if (name && name !== platform) await choosePlatform(name);
  }),
);

$('discord-forget').addEventListener(
  'click',
  guard(async () => {
    if (!window.callbackDesktop) throw new Error('Only the desktop app remembers a login.');
    await window.callbackDesktop.forgetLogin('discord');
    const button = $('discord-forget');
    button.textContent = 'forgotten';
    setTimeout(() => (button.textContent = 'forget my Discord login'), 2000);
  }),
);

// ---------- start ----------

await guard(async () => {
  apply(await api('state'));
  renderList();
})();
