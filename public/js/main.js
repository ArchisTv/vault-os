// Starts Vault OS: registers the apps, opens the desktop, and keeps every
// window live through one connection to the server.

import { h, fill, timeAgo } from './util.js';
import * as store from './store.js';
import { registerApp, initShell, notify, setLive, openApp } from './os.js';
import { renderMap } from './map.js';
import { renderNews } from './news.js';
import { initTerminal } from './terminal.js';
import { renderNotes } from './notes.js';
import { mountStart } from './apps/start.js';
import { mountWorld } from './apps/world.js';
import { mountLatvia } from './apps/latvia.js';
import { mountAdvisor } from './apps/advisor.js';
import { mountPlans } from './apps/plans.js';
import { mountAgents } from './apps/agents.js';
import { mountSettings } from './apps/settings.js';
import { mountMarkets } from './apps/markets.js';
import { mountPresentations } from './apps/presentations.js';
import { mountRegions } from './apps/regions.js';
import { mountToday } from './apps/today.js';
import { mountMonitor } from './apps/monitor.js';
import { startPerf } from './perf.js';

const empty = (body, text) => fill(body, h('p', { class: 'empty' }, text));

// Wraps a renderer that draws from store data into an app that redraws on change.
function fromStore(keys, draw) {
  return (body, ctx) => {
    const run = () => draw(body, ctx);
    const offs = keys.map((k) => ctx.store.on(k, run));
    keys.forEach((k) => ctx.store.ensure(k));
    run();
    return { unmount() { offs.forEach((off) => off()); } };
  };
}

registerApp({
  id: 'overview', title: 'Overview', icon: 'overview', keywords: 'today focus open loops plans steps markets moves outlook predictions stories agents resources cpu ram',
  desc: 'Today: focus, plan steps, market moves and outlook, stories, agents, resources',
  size: { x: 0.07, y: 0.02, w: 0.42, h: 0.95 },
  mount: mountToday,
});

registerApp({
  id: 'monitor', title: 'Monitor', icon: 'monitor', keywords: 'cpu ram gpu memory processor graphics performance speed improve resources usage system',
  desc: 'What Vault OS uses of this computer, and what to improve',
  size: { x: 0.18, y: 0.04, w: 0.64, h: 0.9 },
  mount: mountMonitor,
});

registerApp({
  id: 'start', title: 'Start a business', icon: 'start', keywords: 'how to start money level readiness skills',
  desc: 'How to start, how much it takes, your level',
  size: { x: 0.2, y: 0.05, w: 0.52, h: 0.86 },
  mount: mountStart,
});

registerApp({
  id: 'latvia', title: 'Latvia', icon: 'latvia', keywords: 'map municipality novads region opportunity regions',
  desc: 'Every municipality: room for a business, what is missing',
  size: { x: 0.33, y: 0.02, w: 0.42, h: 0.62 },
  mount: mountLatvia,
});

registerApp({
  id: 'world', title: 'World', icon: 'world', keywords: 'countries map economy farming production imports news mood',
  desc: 'Every country: work, production, farming, needs, news',
  size: { x: 0.16, y: 0.03, w: 0.66, h: 0.92 },
  mount: mountWorld,
});

registerApp({
  id: 'advisor', title: 'Advisor', icon: 'advisor', keywords: 'ask think ideas plan chat help',
  desc: 'Think a place or business through; it writes the plan',
  size: { x: 0.33, y: 0.655, w: 0.42, h: 0.325 },
  bodyClass: 'win-body--chat',
  mount: mountAdvisor,
});

registerApp({
  id: 'plans', title: 'Plans', icon: 'plans', keywords: 'steps who what where how much budget',
  desc: 'Steps: who, what, where, how much, when',
  size: { x: 0.18, y: 0.05, w: 0.62, h: 0.86 },
  mount: mountPlans,
});

registerApp({
  id: 'news', title: 'News', icon: 'news', keywords: 'headlines world latvia impact companies markets',
  desc: 'Latvia and the world, with social impact',
  size: { x: 0.76, y: 0.02, w: 0.235, h: 0.95 },
  mount(body, ctx) {
    const draw = () => renderNews(body, ctx.store.get('news'), (localOnly) => (localOnly ? draw() : ctx.store.load('news')));
    const off = ctx.store.on('news', draw);
    ctx.store.ensure('news');
    draw();
    return { unmount: off };
  },
});

registerApp({
  id: 'markets', title: 'Markets', icon: 'markets', keywords: 'stocks shares etf forex crypto commodities chart trading signals long short picks prices',
  desc: 'Charts of what the news names; today’s signals',
  size: { x: 0.12, y: 0.03, w: 0.74, h: 0.92 },
  mount: mountMarkets,
});

registerApp({
  id: 'regions', title: 'Regions', icon: 'regions', keywords: 'europe regions country nuts eurostat income unemployment jobs map germany france poland estonia lithuania',
  desc: 'Regions of European countries, like the Latvia map',
  size: { x: 0.2, y: 0.04, w: 0.62, h: 0.86 },
  mount: mountRegions,
});

registerApp({
  id: 'presentations', title: 'Presentations', icon: 'slides', keywords: 'slides deck ideas explain presentation what to do when grow expand',
  desc: 'Slide decks that explain ideas: what to do, when, how to grow',
  size: { x: 0.14, y: 0.04, w: 0.7, h: 0.88 },
  mount: mountPresentations,
});

registerApp({
  id: 'agents', title: 'Agents', icon: 'agents', keywords: 'research improve update schedule jobs',
  desc: 'They think, update and improve',
  size: { x: 0.24, y: 0.07, w: 0.56, h: 0.82 },
  mount: mountAgents,
});

registerApp({
  id: 'terminal', title: 'Terminal', icon: 'terminal', keywords: 'claude command chat',
  desc: 'Tell Claude what to do in the vault',
  size: { x: 0.36, y: 0.5, w: 0.44, h: 0.46 },
  bodyClass: 'win-body--terminal',
  mount(body) { initTerminal(body); return {}; },
});

registerApp({
  id: 'notes', title: 'Notes', icon: 'notes', keywords: 'vault obsidian search',
  desc: 'Every note; opens in Obsidian',
  size: { x: 0.42, y: 0.05, w: 0.34, h: 0.86 },
  mount: fromStore(['vault'], (body, ctx) => {
    const m = ctx.store.get('vault');
    if (m) renderNotes(body, m); else empty(body, 'Reading the vault…');
  }),
});

registerApp({
  id: 'vaultmap', title: 'Vault map', icon: 'vaultmap', keywords: 'sectors coverage people',
  desc: 'Sectors you work in, knowledge coverage, people',
  size: { x: 0.28, y: 0.08, w: 0.5, h: 0.78 },
  mount: fromStore(['vault'], (body, ctx) => {
    const m = ctx.store.get('vault');
    if (m) renderMap(body, m); else empty(body, 'Reading the vault…');
  }),
});

registerApp({
  id: 'settings', title: 'Settings', icon: 'settings', keywords: 'theme dark light full screen start windows close',
  desc: 'Look, full screen, start with Windows',
  size: { x: 0.34, y: 0.14, w: 0.36, h: 0.6 },
  mount: mountSettings,
});

// ---- live connection ----------------------------------------------------------------

function connect() {
  const events = new EventSource('/api/events');
  let agentsTimer = null;
  let boot = null;
  events.addEventListener('hello', (e) => {
    // A different boot id means Vault OS was restarted (usually after an
    // update): reload to pick up the new code and the new token. Windows and
    // the advisor conversation are kept in localStorage, so nothing is lost.
    let seen = null;
    try { seen = JSON.parse(e.data).boot || null; } catch { /* older server */ }
    if (boot && seen && seen !== boot) { location.reload(); return; }
    boot = seen || boot;
    setLive(true, 'Live');
    ['vault', 'news', 'world', 'latvia', 'agents', 'settings', 'activity', 'markets', 'today'].forEach((k) => store.reload(k));
  });
  // The Overview gathers from everything, so it reloads (at most every few seconds) when anything changes.
  let todayTimer = null;
  const today = () => { if (!todayTimer) todayTimer = setTimeout(() => { todayTimer = null; store.reload('today'); }, 3000); };
  events.addEventListener('vault', () => { store.reload('vault'); today(); });
  events.addEventListener('news', () => { store.reload('news'); store.reload('markets'); today(); });
  events.addEventListener('markets', () => { store.reload('markets'); today(); });
  events.addEventListener('world', () => store.reload('world'));
  events.addEventListener('latvia', () => store.reload('latvia'));
  events.addEventListener('agents', () => {
    today();
    if (agentsTimer) return;
    agentsTimer = setTimeout(() => { agentsTimer = null; store.reload('agents'); }, 600);
  });
  events.addEventListener('monitor', (e) => { try { store.set('monitorLive', JSON.parse(e.data)); } catch { /* skip */ } });
  events.addEventListener('toast', (e) => notify(JSON.parse(e.data)));
  events.addEventListener('activity', (e) => {
    const a = JSON.parse(e.data);
    store.set('activity', [a, ...(store.get('activity') || [])].slice(0, 60));
    if (a.kind === 'added' && /^12_PLANS\//.test(a.path)) notify({ title: `New plan: ${a.name}`, body: 'The advisor wrote a plan. Open it to see the steps.', kind: 'done', app: 'plans', params: { select: a.name } });
    else if (a.kind === 'added' && /^13_PRESENTATIONS\/(?!Presentations\.md$)/.test(a.path)) notify({ title: `New presentation: ${a.name}`, body: 'Open it to go through the slides.', kind: 'done', app: 'presentations', params: { select: a.name } });
    else if (a.kind !== 'removed' && /^Owner\.md$/.test(a.path)) notify({ title: 'Your profile was updated', body: 'Your level and money are in Start a business.', kind: 'done', app: 'start' });
  });
  events.onerror = () => setLive(false, 'Reconnecting');
}

initShell({ defaults: ['overview', 'latvia', 'advisor', 'news'] });
store.ensure('vault');
store.ensure('activity');
connect();
startPerf();

// The tray shows what Vault OS uses right now; a click opens the Monitor.
(() => {
  const btn = document.getElementById('tray-sys');
  if (!btn) return;
  btn.addEventListener('click', () => openApp('monitor'));
  store.on('monitorLive', (m) => {
    if (!m) return;
    btn.hidden = false;
    // The whole of Vault OS, as the governor counts it: the server plus the programs it
    // started and its window (kids, kidsMB come from the probe; null until the first one).
    const cpu = m.cpu + (m.kids || 0);
    const ram = m.rss + (m.kidsMB || 0);
    fill(btn, h('span', { class: 'sys-dot', 'data-busy': m.ops && m.ops.length ? 'yes' : 'no' }), `${cpu.toFixed(1)}% · ${ram} MB`);
    btn.title = `Vault OS uses ${cpu.toFixed(1)}% of the processor and ${ram} MB of memory (server ${m.rss} MB${m.kidsMB ? `, window and programs it started ${m.kidsMB} MB` : ''})${m.ops && m.ops.length ? `; working on: ${m.ops.join(', ')}` : ''}. Your computer: ${m.pcCpu != null ? `${Math.round(m.pcCpu)}% processor, ` : ''}${(m.pcUsed / 1024).toFixed(1)} of ${Math.round(m.pcTotal / 1024)} GB memory${m.gpu != null ? `, graphics card ${Math.round(m.gpu)}%` : ''}. Click for the Monitor.`;
  });
})();

// Relative times ("3 min ago") stay current without redrawing.
setInterval(() => {
  for (const el of document.querySelectorAll('[data-at]')) el.textContent = timeAgo(Number(el.dataset.at));
}, 30e3);
