// Vault OS shell: apps and their windows (drag, resize, snap to an edge,
// minimize, maximize, close), the taskbar, Start with search, notifications,
// the agents indicator, the clock and full screen.

import { h, fill, timeAgo, obsidianUrl, post } from './util.js';
import { icon } from './icons.js';
import * as store from './store.js';

const KEY = 'vaultos.shell.v2';
const $ = (id) => document.getElementById(id);
const desk = $('desk');
const tasks = $('tasks');
const iconsEl = $('icons');
const snapEl = $('snap');
const startEl = $('start');
const startBtn = $('start-btn');
const centerEl = $('center');
const bell = $('bell');
const bellN = $('bell-n');
const toastsEl = $('toasts');

const apps = new Map();
const wins = new Map();
let layout = { open: [], pos: {} };
let top = 10;
const narrow = () => matchMedia('(max-width: 900px)').matches;
const fold = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function loadLayout() {
  try { layout = { open: [], pos: {}, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { /* defaults */ }
}
function saveLayout() {
  layout.open = [...wins.keys()];
  try { localStorage.setItem(KEY, JSON.stringify(layout)); } catch { /* layout not remembered */ }
}

export function registerApp(def) { apps.set(def.id, def); }
const appList = () => [...apps.values()];

const ctx = { open: (id, params) => openApp(id, params), notify: (n) => notify(n), store };

// ---- windows --------------------------------------------------------------------------

function place(w) {
  const st = w.st;
  w.el.hidden = Boolean(st.min);
  w.el.classList.toggle('is-max', Boolean(st.max));
  if (narrow()) { w.el.style.left = w.el.style.top = w.el.style.width = w.el.style.height = ''; return; }
  const W = desk.clientWidth;
  const H = desk.clientHeight;
  w.el.style.width = `${Math.round(Math.max(320, Math.min(W, st.w * W)))}px`;
  w.el.style.height = `${Math.round(Math.max(200, Math.min(H, st.h * H)))}px`;
  w.el.style.left = `${Math.round(Math.min(Math.max(0, st.x * W), W - 140))}px`;
  w.el.style.top = `${Math.round(Math.min(Math.max(0, st.y * H), H - 40))}px`;
}

function remember(w) {
  layout.pos[w.id] = { x: w.st.x, y: w.st.y, w: w.st.w, h: w.st.h, max: w.st.max };
  saveLayout();
}

export function focusApp(id) {
  const w = wins.get(id);
  if (!w) return;
  if (w.st.min) { w.st.min = false; place(w); }
  w.el.style.zIndex = String(++top);
  for (const x of wins.values()) x.el.classList.toggle('is-active', x === w);
  syncTasks();
}

function minimize(id) {
  const w = wins.get(id);
  if (!w) return;
  w.st.min = true;
  w.el.classList.remove('is-active');
  place(w);
  syncTasks();
}

function toggleMax(id) {
  const w = wins.get(id);
  if (!w) return;
  w.st.max = !w.st.max;
  place(w);
  remember(w);
  focusApp(id);
}

export function closeApp(id) {
  const w = wins.get(id);
  if (!w) return;
  try { if (w.inst && w.inst.unmount) w.inst.unmount(); } catch (e) { console.error(e); }
  resizeObs.unobserve(w.el);
  w.el.remove();
  wins.delete(id);
  saveLayout();
  syncTasks();
}

export function openApp(id, params) {
  const def = apps.get(id);
  if (!def) return;
  closeMenus();
  let w = wins.get(id);
  if (!w) {
    const n = wins.size;
    const d = def.size || { x: 0.14 + (n % 5) * 0.035, y: 0.05 + (n % 5) * 0.04, w: 0.5, h: 0.72 };
    const st = { x: d.x, y: d.y, w: d.w, h: d.h, max: false, min: false, ...(layout.pos[id] || {}) };
    const body = h('div', { class: `win-body${def.bodyClass ? ` ${def.bodyClass}` : ''}` });
    const el = h('section', { class: 'win', 'data-app': id, 'aria-labelledby': `t-${id}` },
      h('header', { class: 'win-bar' },
        h('span', { class: 'ico-s' }, icon(def.icon)),
        h('h2', { id: `t-${id}` }, def.title),
        h('div', { class: 'win-ctl' },
          h('button', { type: 'button', title: 'Minimize', 'aria-label': `Minimize ${def.title}`, onclick: () => minimize(id) }, '–'),
          h('button', { type: 'button', title: 'Maximize', 'aria-label': `Maximize ${def.title}`, onclick: () => toggleMax(id) }, '□'),
          h('button', { type: 'button', class: 'close', title: 'Close', 'aria-label': `Close ${def.title}`, onclick: () => closeApp(id) }, '×'))),
      body);
    desk.append(el);
    w = { id, def, el, body, st, inst: {} };
    wins.set(id, w);
    el.addEventListener('pointerdown', () => focusApp(id));
    makeDraggable(w);
    place(w);
    resizeObs.observe(el);
    try {
      w.inst = def.mount(body, ctx, params || {}) || {};
    } catch (e) {
      console.error(e);
      fill(body, h('p', { class: 'empty' }, `This app could not start: ${e.message}`));
    }
    saveLayout();
  } else if (params && w.inst.params) {
    w.inst.params(params);
  }
  focusApp(id);
  reveal(w);
}

// On a narrow screen the windows stack in one column: bring the one asked for into
// view (not while the saved windows reopen at start, and not on a click inside one).
let booting = false;
function reveal(w) {
  if (!narrow() || booting || !w || w.st.min) return;
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  w.el.scrollIntoView({ block: 'start', behavior: still ? 'auto' : 'smooth' });
}

function showSnap(kind) {
  if (!kind) { snapEl.hidden = true; return; }
  const W = desk.clientWidth;
  const H = desk.clientHeight;
  const r = kind === 'max' ? [6, 6, W - 12, H - 12] : kind === 'left' ? [6, 6, W / 2 - 9, H - 12] : [W / 2 + 3, 6, W / 2 - 9, H - 12];
  Object.assign(snapEl.style, { left: `${r[0]}px`, top: `${r[1]}px`, width: `${r[2]}px`, height: `${r[3]}px` });
  snapEl.hidden = false;
}

// Drag by the title bar; drop on the top edge to maximize, on a side to fill that half.
function makeDraggable(w) {
  const bar = w.el.querySelector('.win-bar');
  bar.addEventListener('dblclick', (e) => { if (!e.target.closest('button')) toggleMax(w.id); });
  bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button') || narrow()) return;
    const box = desk.getBoundingClientRect();
    if (w.st.max) {
      w.st.max = false;
      place(w);
      w.el.style.left = `${Math.max(0, e.clientX - box.left - w.el.offsetWidth / 2)}px`;
      w.el.style.top = '0px';
    }
    const sx = e.clientX;
    const sy = e.clientY;
    const left = w.el.offsetLeft;
    const topPx = w.el.offsetTop;
    let snap = null;
    bar.setPointerCapture(e.pointerId);
    const move = (ev) => {
      w.el.style.left = `${Math.min(Math.max(120 - w.el.offsetWidth, left + ev.clientX - sx), desk.clientWidth - 120)}px`;
      w.el.style.top = `${Math.min(Math.max(0, topPx + ev.clientY - sy), desk.clientHeight - 40)}px`;
      const px = ev.clientX - box.left;
      const py = ev.clientY - box.top;
      snap = py <= 2 ? 'max' : px <= 4 ? 'left' : px >= desk.clientWidth - 4 ? 'right' : null;
      showSnap(snap);
    };
    const up = () => {
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
      bar.removeEventListener('pointercancel', up);
      showSnap(null);
      if (snap === 'max') w.st.max = true;
      else if (snap) Object.assign(w.st, { x: snap === 'left' ? 0 : 0.5, y: 0, w: 0.5, h: 1, max: false });
      else { w.st.x = w.el.offsetLeft / desk.clientWidth; w.st.y = w.el.offsetTop / desk.clientHeight; }
      place(w);
      remember(w);
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
    bar.addEventListener('pointercancel', up);
  });
}

let resizeTimer;
const resizeObs = new ResizeObserver((entries) => {
  if (narrow()) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    for (const { target } of entries) {
      const w = wins.get(target.dataset.app);
      if (!w || w.st.max || w.st.min || !target.isConnected) continue;
      w.st.w = target.offsetWidth / desk.clientWidth;
      w.st.h = target.offsetHeight / desk.clientHeight;
      remember(w);
    }
  }, 300);
});

function syncTasks() {
  fill(tasks, [...wins.values()].map((w) => {
    const active = !w.st.min && w.el.classList.contains('is-active');
    return h('button', {
      type: 'button',
      class: `task${active ? ' is-active' : ''}${w.st.min ? ' is-min' : ''}`,
      title: w.def.title,
      onclick: () => { if (active) minimize(w.id); else { focusApp(w.id); reveal(w); } },
    }, h('span', { class: 'ico-s' }, icon(w.def.icon)), h('span', { class: 't' }, w.def.title));
  }));
}

// ---- Start ------------------------------------------------------------------------------

function appItem(a) {
  return h('button', { type: 'button', class: 'start-item', onclick: () => openApp(a.id) },
    h('span', { class: 'ico' }, icon(a.icon)), h('span', { class: 't' }, a.title), h('span', { class: 'd' }, a.desc));
}

function item(iconName, title, desc, onclick) {
  return h('button', { type: 'button', class: 'start-item', onclick },
    h('span', { class: 'ico' }, icon(iconName)), h('span', { class: 't' }, title), h('span', { class: 'd' }, desc));
}

function results(raw) {
  const q = fold(raw);
  const out = [];
  const hitApps = appList().filter((a) => fold(`${a.title} ${a.desc} ${a.keywords || ''}`).includes(q));
  if (hitApps.length) out.push(h('h3', {}, 'Apps'), h('div', { class: 'start-apps' }, hitApps.map(appItem)));
  const lv = store.get('latvia');
  const wd = store.get('world');
  const places = [
    ...((lv && lv.units) || []).filter((u) => fold(u.name).includes(q)).slice(0, 6)
      .map((u) => item('place', u.name, 'Latvia — open on the map', () => openApp('latvia', { select: u.id }))),
    ...((wd && wd.geo && wd.geo.items) || []).filter((c) => fold(c.name).includes(q)).slice(0, 6)
      .map((c) => item('world', c.name, `${c.continent || 'Country'} — open on the world map`, () => openApp('world', { select: c.id }))),
  ];
  if (places.length) out.push(h('h3', {}, 'Places'), h('div', {}, places));
  const vault = store.get('vault');
  const notes = vault ? vault.notes.filter((n) => fold(`${n.name} ${n.summary}`).includes(q)).slice(0, 8) : [];
  if (notes.length) {
    out.push(h('h3', {}, 'Notes'), h('div', {}, notes.map((n) => h('a', { class: 'start-item', href: obsidianUrl(vault.vaultName, n.path), onclick: () => closeMenus() },
      h('span', { class: 'ico' }, icon('note')), h('span', { class: 't' }, n.name), h('span', { class: 'd' }, n.summary || n.type)))));
  }
  out.push(h('h3', {}, 'Ask'), h('div', {}, item('advisor', `Ask the advisor: “${raw}”`, 'Opens the advisor with this question', () => openApp('advisor', { draft: raw }))));
  return out;
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => notify({ title: 'Full screen is not available', body: 'Press F11 instead.', kind: 'error' }));
  closeMenus();
}

async function shutdown() {
  try { await post('/api/shutdown'); } catch { /* already stopped */ }
  document.body.append(h('div', { class: 'closed' }, h('h1', {}, 'Vault OS is closed'), h('p', { class: 'quiet' }, 'You can close this window. Open Vault OS again from the desktop shortcut.')));
}

function openStart() {
  closeCenter();
  store.ensure('latvia');
  store.ensure('world');
  const input = h('input', { type: 'search', placeholder: 'Search apps, places, notes — or ask', 'aria-label': 'Search' });
  const list = h('div', { class: 'start-body' });
  const draw = () => {
    const q = input.value.trim();
    fill(list, q ? results(q) : [h('h3', {}, 'Apps'), h('div', { class: 'start-apps' }, appList().map(appItem))]);
  };
  input.addEventListener('input', draw);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const first = list.querySelector('.start-item'); if (first) first.click(); }
    if (e.key === 'Escape') closeMenus();
  });
  const vault = store.get('vault');
  fill(startEl,
    h('div', { class: 'start-search' }, input),
    list,
    h('div', { class: 'start-foot' },
      h('span', { class: 'who' }, vault ? `Vault: ${vault.vaultName} · ${vault.counts.notes} notes` : 'Vault'),
      h('button', { type: 'button', class: 'btn', onclick: toggleFullscreen }, document.fullscreenElement ? 'Exit full screen' : 'Full screen'),
      h('button', { type: 'button', class: 'btn', onclick: () => openApp('settings') }, 'Settings'),
      h('button', { type: 'button', class: 'btn', onclick: shutdown, title: 'Stops Vault OS on this computer' }, 'Close Vault OS')));
  draw();
  startEl.hidden = false;
  startBtn.setAttribute('aria-expanded', 'true');
  input.focus();
}

function closeStart() {
  startEl.hidden = true;
  startBtn.setAttribute('aria-expanded', 'false');
}

// ---- notifications ---------------------------------------------------------------------

const feed = [];
let unread = 0;

function syncBell() {
  bellN.hidden = !unread;
  bellN.textContent = String(unread);
}

function drawCenter() {
  fill(centerEl,
    h('div', { class: 'center-head' }, h('h2', {}, 'Notifications'),
      h('button', { type: 'button', class: 'btn', onclick: () => { feed.length = 0; drawCenter(); } }, 'Clear')),
    feed.length
      ? h('ul', { class: 'center-list' }, feed.map((n) => h('li', {},
        h('time', { 'data-at': n.at }, timeAgo(n.at)),
        n.app ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); openApp(n.app, n.params); } }, n.title) : h('b', {}, n.title),
        n.body ? h('p', { class: 'quiet', style: 'margin:2px 0 0' }, n.body) : null)))
      : h('p', { class: 'empty', style: 'padding:12px 14px' }, 'Nothing new. Agents, plans and data updates report here.'),
    h('div'));
}

function openCenter() {
  closeStart();
  unread = 0;
  syncBell();
  drawCenter();
  centerEl.hidden = false;
  bell.setAttribute('aria-expanded', 'true');
}

function closeCenter() {
  centerEl.hidden = true;
  bell.setAttribute('aria-expanded', 'false');
}

function closeMenus() { closeStart(); closeCenter(); }

export function notify({ title, body = '', kind = 'info', app = null, params = null }) {
  feed.unshift({ title, body, kind, app, params, at: Date.now() });
  feed.length = Math.min(feed.length, 40);
  if (centerEl.hidden) { unread++; syncBell(); } else drawCenter();
  let timer;
  const t = h('div', {
    class: 'toast', 'data-kind': kind, role: 'status',
    onclick: (e) => { if (e.target.closest('button')) return; if (app) openApp(app, params); t.remove(); },
  },
  h('div', {}, h('b', {}, title), body ? h('p', {}, body) : null),
  h('button', { type: 'button', 'aria-label': 'Dismiss', onclick: () => t.remove() }, '×'));
  toastsEl.prepend(t);
  while (toastsEl.children.length > 4) toastsEl.lastChild.remove();
  timer = setTimeout(() => t.remove(), 7000);
  t.addEventListener('mouseenter', () => clearTimeout(timer));
  t.addEventListener('mouseleave', () => { timer = setTimeout(() => t.remove(), 2500); });
}

// ---- tray --------------------------------------------------------------------------------

export function setLive(on, text) {
  $('live').dataset.state = on ? 'on' : 'off';
  $('live-text').textContent = text;
}

function startClock() {
  const el = $('clock');
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
  const date = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const tick = () => {
    const now = new Date();
    fill(el, time.format(now), h('br'), h('small', { class: 'quiet' }, date.format(now)));
    el.dateTime = now.toISOString();
  };
  tick();
  setInterval(tick, 10e3);
}

function agentsTray() {
  const btn = $('tray-agents');
  const badge = $('agents-n');
  btn.addEventListener('click', () => openApp('agents'));
  store.on('agents', (list) => {
    const running = (list || []).filter((a) => a.state === 'running');
    btn.hidden = !running.length;
    btn.classList.toggle('spinning', running.length > 0);
    btn.title = running.length ? `Working: ${running.map((a) => a.name).join(', ')}` : 'Agents';
    badge.hidden = running.length < 2;
    badge.textContent = String(running.length);
  });
  store.ensure('agents');
}

// ---- start-up ----------------------------------------------------------------------------

export function initShell({ defaults }) {
  loadLayout();
  fill(iconsEl, appList().map((a) => h('button', { type: 'button', class: 'dicon', title: a.desc, onclick: () => openApp(a.id) },
    h('span', { class: 'ico' }, icon(a.icon)), a.title)));
  startBtn.addEventListener('click', () => (startEl.hidden ? openStart() : closeStart()));
  bell.addEventListener('click', () => (centerEl.hidden ? openCenter() : closeCenter()));
  document.addEventListener('pointerdown', (e) => {
    if (!startEl.hidden && !startEl.contains(e.target) && !startBtn.contains(e.target)) closeStart();
    if (!centerEl.hidden && !centerEl.contains(e.target) && !bell.contains(e.target)) closeCenter();
  });
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.code === 'Space') { e.preventDefault(); if (startEl.hidden) openStart(); else closeStart(); }
    if (e.key === 'Escape') closeMenus();
    if (e.ctrlKey && e.key === '`') { e.preventDefault(); openApp('terminal'); }
  });
  window.addEventListener('resize', () => { for (const w of wins.values()) place(w); });
  startClock();
  agentsTray();
  const open = layout.open && layout.open.length ? layout.open : defaults;
  booting = true;
  try { for (const id of open) if (apps.has(id)) openApp(id); } finally { booting = false; }
}
