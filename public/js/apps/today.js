// Overview — what to act on today, in one look:
//   Now      the focus and open loops from Home (first sentence; the rest folds open)
//   Plans    each plan's progress and its next steps, ticked off here
//   Markets  the biggest moves, the outlook's strongest calls, and its measured hit rate
//   Stories  the biggest stories now
//   Agents   what is running, what failed, what runs next
//   Vault OS what it uses of this computer against its share (Settings)
// Everything else lives in its own app. Markets: signals from the past, not advice.

import { h, s, fill, timeAgo, plural, range, noteLink, safeHref, post } from '../util.js';

const KIND_ONE = { stock: 'share', etf: 'fund', forex: 'currency', crypto: 'crypto', commodity: 'commodity' };
const dateFmt = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
const timeFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const pct = (v, d = 1) => (Number.isFinite(v) ? `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(d)}%` : '—');
const pc = (v) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '—');
const ARROW = { up: '▲', down: '▼', unclear: '■' };
const fmtPrice = (v) => (!Number.isFinite(v) ? '—' : v >= 1000 ? v.toLocaleString('en-GB', { maximumFractionDigits: 0 }) : v >= 1 ? v.toFixed(2) : v.toPrecision(3));

function card(cls, title, extra, ...kids) {
  return h('section', { class: `t-card ${cls}` }, h('div', { class: 't-head' }, h('h3', {}, title), extra || null), ...kids);
}
const openBtn = (ctx, app, label, params) => h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => ctx.open(app, params) }, label);

// A small line of recent values; the budget as a dashed line when given.
function spark(values, { max, line } = {}) {
  const w = 120;
  const hh = 26;
  const v = (values || []).filter(Number.isFinite);
  if (v.length < 2) return h('span', { class: 't-spark t-spark--empty' });
  const top = Math.max(max || 0, line || 0, ...v) || 1;
  const y = (x) => (hh - 1 - (x / top) * (hh - 2)).toFixed(1);
  const pts = v.map((x, i) => `${((i / (v.length - 1)) * w).toFixed(1)},${y(x)}`).join(' ');
  return s('svg', { class: 't-spark', viewBox: `0 0 ${w} ${hh}`, width: w, height: hh, 'aria-hidden': 'true' },
    line ? s('line', { x1: 0, x2: w, y1: y(line), y2: y(line), class: 't-spark-budget' }) : null,
    s('polyline', { points: pts }));
}

// "▲ up · medium" for one horizon of the outlook.
function call(x, label) {
  if (!x) return h('span', { class: 'quiet' }, '—');
  return h('span', { class: `t-call t-call--${x.dir}`, title: `${label}: ${pc(x.p)} chance higher${x.reason ? ` — ${x.reason}` : ''}` },
    h('b', {}, `${ARROW[x.dir]} ${x.dir}`), h('small', {}, ` ${x.conf}`));
}

// ---- Now ----------------------------------------------------------------------------------

function nowCard(t) {
  const n = t.now;
  return card('t-now', 'Now', null,
    n.focus ? h('p', { class: 't-focus' }, h('b', {}, 'Focus: '), n.focus) : h('p', { class: 'quiet' }, 'No focus written in Home yet.'),
    n.loops.length ? [
      h('h4', {}, `Open loops (${n.loops.length})`),
      h('ul', { class: 't-loops' }, n.loops.map((l) => h('li', {},
        l.rest ? h('details', {}, h('summary', {}, l.head), h('p', {}, l.rest)) : h('span', {}, l.head)))),
    ] : h('p', { class: 'quiet' }, 'No open loops in Home.'),
    h('p', { class: 'src' }, 'From Home → Now.'));
}

// ---- Plans --------------------------------------------------------------------------------

function plansCard(t, vault, ctx, state) {
  const ask = (b) => ctx.open('advisor', { context: { kind: 'business', id: b, label: b }, ask: `Make a start plan for ${b}: where to start, steps with who, what, where, how much and when, and a budget. Ask me what you need to know first, one question at a time.` });
  const tick = async (p, step, done) => {
    state.busy = `${p.path}:${step.n}`;
    try { await post('/api/plans/toggle', { path: p.path, n: step.n, done }); } catch (e) { ctx.notify({ title: 'The step could not be saved', body: e.message, kind: 'error' }); }
    state.busy = '';
    ctx.store.load('today');
  };
  const planRow = (p) => {
    const frac = p.total ? p.done / p.total : 0;
    return h('article', { class: 't-plan' },
      h('div', { class: 't-plan-head' },
        h('b', {}, vault ? noteLink(vault, p.name) : p.name),
        h('span', { class: 'chip' }, p.status || 'no status'),
        p.place ? h('span', { class: 'quiet' }, p.place) : null),
      h('div', { class: 't-progress', role: 'img', 'aria-label': `${p.done} of ${p.total} steps done` },
        h('span', { class: 't-progress-done', style: `width:${frac * 100}%` }), h('span', { class: 't-progress-left', style: `width:${(1 - frac) * 100}%` })),
      h('p', { class: 't-line' }, `${p.done} of ${plural(p.total, 'step')} done`,
        p.cost.high ? ` · spent ${range(p.spent)} of ${range(p.cost)}` : '', p.unknownCosts ? ` · ${plural(p.unknownCosts, 'cost')} unknown` : ''),
      p.next.length ? h('ol', { class: 't-steps' }, p.next.map((st) => h('li', {},
        h('input', { type: 'checkbox', disabled: Boolean(state.busy), 'aria-label': `Step ${st.n} done: ${st.step}`, onchange: (e) => tick(p, st, e.target.checked) }),
        h('span', {}, h('b', {}, `${st.n}. `), st.step,
          h('span', { class: 'm' }, [st.who, st.where, st.cost ? `€${st.cost.replace(/^€/, '')}` : null, st.time].filter(Boolean).join(' · ')))))) : h('p', { class: 'quiet' }, 'Every step is done — check its Ends-when.'));
  };
  return card('t-plans', 'Plans — next steps', openBtn(ctx, 'plans', 'Open Plans'),
    t.plans.length ? t.plans.map(planRow) : h('p', { class: 'quiet' }, 'No plan yet. A plan is written when you agree to a way forward with the advisor.'),
    t.noPlan.length ? [h('h4', {}, 'Without a plan'),
      h('ul', { class: 't-noplan' }, t.noPlan.map((b) => h('li', {},
        h('span', {}, vault ? noteLink(vault, b.name) : b.name, h('span', { class: 'quiet' }, ` · ${b.status || 'no stage'} · ${b.known} of ${b.total} parts known${b.questions ? ` · ${plural(b.questions, 'open question')}` : ''}`)),
        h('button', { type: 'button', class: 'btn', onclick: () => ask(b.name) }, 'Make a start plan'))))] : null);
}

// ---- Markets ------------------------------------------------------------------------------

function marketsCard(t, ctx) {
  const m = t.markets;
  const open = (sym) => ctx.open('markets', { symbol: sym });
  const name = (r) => h('button', { type: 'button', class: 'linkish', onclick: () => open(r.ticker) }, r.name, h('small', {}, ` ${KIND_ONE[r.kind] || r.kind}`));
  const moves = m.moves.length ? h('table', { class: 't-table' },
    h('thead', {}, h('tr', {}, ['', 'Price', 'Today', 'Next session', 'Next 5'].map((x, i) => h('th', { class: i === 1 || i === 2 ? 'n' : null }, x)))),
    h('tbody', {}, m.moves.map((r) => h('tr', {},
      h('td', {}, name(r)),
      h('td', { class: 'n' }, `${fmtPrice(r.price)} ${r.currency || ''}`),
      h('td', { class: 'n' }, h('span', { class: `move move--${r.change1d > 0 ? 'up' : r.change1d < 0 ? 'down' : 'flat'}` }, pct(r.change1d))),
      h('td', {}, call(r.h1, 'Next session')),
      h('td', {}, call(r.h5, 'Next 5 sessions')))))) : h('p', { class: 'quiet' }, 'No prices yet — the first ranking runs a minute or two after Vault OS starts.');
  const side = (title, list, dir) => h('div', { class: 't-side' },
    h('h4', {}, title),
    list.length ? h('ul', { class: 't-calls' }, list.map((r) => h('li', { 'data-dir': dir },
      name(r), ' ', call(r.h5, 'Next 5 sessions'),
      r.h5 && r.h5.reason ? h('span', { class: 'm' }, r.h5.reason) : null))) : h('p', { class: 'quiet' }, 'Nothing leans this way clearly.'));
  const rec = (hz, label) => {
    const r = m.record[hz];
    const live = r.calls ? `${pc(r.acc)} right (${r.hits} of ${r.calls})` : r.made ? `${plural(r.made, 'outlook')} logged, none judged yet` : 'none logged yet';
    const bt = r.backtest && r.backtest.calls ? `; backtest ${pc(r.backtest.acc)} of ${r.backtest.calls.toLocaleString('en-GB')}` : '';
    return h('li', {}, h('b', {}, `${label}: `), live, bt);
  };
  return card('t-markets', 'Markets', openBtn(ctx, 'markets', 'Open Markets'),
    h('h4', {}, 'Biggest moves today'),
    moves,
    h('div', { class: 't-sides' },
      side('Outlook leans up — next 5 sessions', m.up, 'up'),
      side('Outlook leans down — next 5 sessions', m.down, 'down')),
    h('h4', {}, 'How the outlook has done'),
    h('ul', { class: 't-facts' }, rec(1, 'Next session'), rec(5, 'Next 5 sessions'),
      m.learner ? h('li', {}, h('b', {}, 'Learner (5 sessions): '), `${pc(m.learner.acc)} right (${m.learner.right} of ${m.learner.judged})`) : null),
    h('p', { class: 't-note' }, `${m.counts ? `${m.counts.up} lean up, ${m.counts.down} down, ${m.counts.unclear} unclear of ${m.instruments}` : ''}${m.outlookAt ? ` · worked out ${timeAgo(m.outlookAt)}` : ''}. Patterns from saved prices and headlines — informational only, not financial advice. The backtest leaves out the learner and the community.`));
}

// ---- Stories, agents, system -----------------------------------------------------------------

function storiesCard(t, ctx) {
  return card('t-stories', 'Biggest stories now', openBtn(ctx, 'news', 'Open News'),
    t.stories.length ? h('ol', { class: 't-list' }, t.stories.map((x, i) => {
      const href = safeHref(x.link);
      return h('li', { 'data-impact': x.impact },
        h('span', { class: 't-n' }, String(i + 1)),
        h('div', {},
          href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, x.title) : x.title,
          h('span', { class: 'm' }, `${plural(x.n, 'source')} · ${x.impact} impact${x.scale ? ` · ${x.scale}` : ''} · `, h('span', { 'data-at': x.at }, timeAgo(x.at)),
            x.for && x.for.length ? h('b', { class: 't-for' }, ` · touches ${x.for.join(', ')}`) : null)));
    })) : h('p', { class: 'quiet' }, 'No story is told by two sources yet.'));
}

function agentsCard(t, ctx) {
  const stateText = (a) => (a.state === 'running' ? 'working now' : a.waiting ? 'waiting: over its share' : a.ok ? 'ok' : 'failed');
  return card('t-agents', 'Agents', openBtn(ctx, 'agents', 'Open Agents'),
    h('table', { class: 't-table t-agents-table' },
      h('thead', {}, h('tr', {}, ['', 'State', 'Last run', 'Next'].map((x) => h('th', {}, x)))),
      h('tbody', {}, t.agents.map((a) => h('tr', { 'data-ok': a.state === 'running' ? 'run' : a.ok ? 'ok' : 'bad', title: a.text || null },
        h('td', {}, a.name, a.claude ? h('small', { class: 'quiet' }, ' · Claude') : null),
        h('td', { class: 't-state' }, stateText(a)),
        h('td', {}, a.at ? h('span', { 'data-at': a.at }, timeAgo(a.at)) : '—'),
        h('td', { class: 'quiet' }, a.scheduled && a.nextAt ? (a.nextAt <= Date.now() ? 'due' : `${timeFmt.format(a.nextAt)}${a.nextAt - Date.now() > 864e5 ? ` (${Math.round((a.nextAt - Date.now()) / 864e5)} d)` : ''}`) : a.scheduled ? 'scheduled' : 'by itself or on Run')))) ),
    h('p', { class: 'src' }, 'Agents marked Claude run only when you press Run or switch on their schedule; they use your Claude plan.'));
}

function systemCard(t, ctx) {
  const y = t.system;
  const b = y.budget;
  const meter = (label, value, frac, lvl, sub, sp) => h('div', { class: `t-meter t-meter--${lvl}` },
    h('span', { class: 't-meter-t' }, label),
    h('b', {}, value),
    h('span', { class: 't-bar', 'aria-hidden': 'true' }, h('i', { style: `width:${Math.max(1, Math.min(100, frac * 100))}%` })),
    h('span', { class: 'm' }, sub),
    sp || null);
  const word = { ok: 'within its share', near: 'close to its share', over: 'over its share — background work waits' };
  return card('t-system', 'Vault OS on this computer', h('span', { class: 'btn-row' }, openBtn(ctx, 'monitor', 'Monitor'), openBtn(ctx, 'settings', 'Settings')),
    h('p', { class: `t-line t-level--${y.level}` }, h('b', {}, `Share: ${b}% — `), word[y.level] || y.level),
    h('div', { class: 't-meters' },
      meter('Processor', `${y.cpu.toFixed(1)}%`, y.cpu / b, y.levels.cpu, `of the whole computer; budget ${b}%`, spark(y.spark, { line: b, max: b * 0.25 })),
      meter('Memory', `${(y.ramMB / 1024).toFixed(2)} GB`, y.ramPct / b, y.levels.ram, `${y.ramPct.toFixed(1)}% of memory; budget ${b}%`, spark(y.ramSpark, { line: b, max: b * 0.25 })),
      meter('Graphics', y.gpu === null ? '—' : `${y.gpu.toFixed(1)}%`, (y.gpu || 0) / b, y.levels.gpu, y.gpu === null ? 'not read yet' : `its own; card in all ${y.gpuAll === null ? '—' : `${Math.round(y.gpuAll)}%`}`)),
    y.heavy.length ? h('p', { class: 't-line' }, h('b', {}, 'Used the most today: '), y.heavy.map((r) => `${r.name} ${r.sec >= 90 ? `${Math.round(r.sec / 60)} min` : `${Math.round(r.sec)} s`}`).join(' · ')) : null,
    y.findings ? h('p', { class: 't-line bad' }, `${plural(y.findings, 'thing')} to look at in the Monitor.`) : null,
    h('p', { class: 'src' }, `Server, its worker threads and the programs it started (Claude sessions), last minute; the window's script memory included. Priority: ${y.priority}. Lines: the last hour; dashed: the budget.`));
}

export function mountToday(body, ctx) {
  const state = { busy: '' };
  function draw() {
    const t = ctx.store.get('today');
    const vault = ctx.store.get('vault');
    if (!t || !t.now) { fill(body, h('p', { class: 'empty' }, ctx.store.error('today') || 'Putting today together…')); return; }
    const scroll = body.scrollTop;
    const openLoops = new Set([...body.querySelectorAll('.t-loops details[open] summary')].map((x) => x.textContent));
    fill(body,
      h('header', { class: 't-top' }, h('h2', {}, dateFmt.format(new Date()))),
      h('div', { class: 't-grid' },
        nowCard(t),
        plansCard(t, vault, ctx, state),
        marketsCard(t, ctx),
        storiesCard(t, ctx),
        agentsCard(t, ctx),
        systemCard(t, ctx)));
    for (const d of body.querySelectorAll('.t-loops details')) if (openLoops.has(d.querySelector('summary').textContent)) d.open = true;
    body.scrollTop = scroll;
  }
  const offs = [ctx.store.on('today', draw), ctx.store.on('vault', draw)];
  ctx.store.ensure('today');
  ctx.store.ensure('vault');
  draw();
  const timer = setInterval(() => ctx.store.load('today'), 60e3);
  return { unmount() { offs.forEach((off) => off()); clearInterval(timer); } };
}
