// Monitor: how much of the computer Vault OS uses, what it is working on, how
// its sources and answers perform, and what to improve. While this window is
// open the server also samples the graphics card and the busiest programs, and
// the window measures its own frame rate. Everything stays on this computer.

import { h, s, fill, getJson, post, timeAgo, plural } from '../util.js';
import { setFpsWatch } from '../perf.js';

const timeFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const hourFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const ms = (v) => (v == null ? '—' : v >= 10000 ? `${(v / 1000).toFixed(0)} s` : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
const gb = (mb) => `${(mb / 1024).toFixed(1)} GB`;
const LEVEL = { warn: 'Look at this', info: 'Good to know', ok: 'Fine' };
const dayFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit' });
const mins = (sec) => (sec >= 3600 ? `${(sec / 3600).toFixed(1)} h` : sec >= 90 ? `${Math.round(sec / 60)} min` : `${sec < 10 ? sec.toFixed(1) : Math.round(sec)} s`);
const SHARE = { ok: 'within its share', near: 'close to its share', over: 'over its share — background work waits' };

// One shared axis per chart. series: [{ values, cls, label }]; times: ms per point.
function lineChart({ series, times, max, unit, width, height = 150, fmtTime = hourFmt }) {
  const n = times.length;
  const wrap = h('div', { class: 'mon-chart' });
  if (n < 2) return fill(wrap, h('p', { class: 'quiet' }, 'Collecting — the first points appear within a minute.'));
  const M = { l: 6, r: 52, t: 8, b: 20 };
  const W = width - M.l - M.r;
  const H = height - M.t - M.b;
  const top = Math.max(max || 0, ...series.flatMap((x) => x.values.filter(Number.isFinite))) || 1;
  const nice = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10000, 20000, 50000].find((v) => v >= top) || top;
  const x = (i) => M.l + (i / (n - 1)) * W;
  const y = (v) => M.t + (1 - v / nice) * H;
  const path = (vals) => {
    let d = '';
    vals.forEach((v, i) => { if (Number.isFinite(v)) d += `${d && Number.isFinite(vals[i - 1]) ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`; });
    return d;
  };
  const area = (vals) => { const d = path(vals); return d ? `${d}L${x(n - 1).toFixed(1)},${y(0)}L${x(0).toFixed(1)},${y(0)}Z` : ''; };
  const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img', 'aria-label': series.map((x2) => x2.label).join(', ') },
    [0, 0.5, 1].map((f) => [
      s('line', { x1: M.l, x2: M.l + W, y1: y(nice * f), y2: y(nice * f), class: 'pc-grid' }),
      s('text', { x: width - M.r + 6, y: y(nice * f) + 4, class: 'pc-axis' }, `${+(nice * f).toFixed(2)}${unit}`),
    ]),
    [0, 0.5, 1].map((f) => { const i = Math.round(f * (n - 1)); return s('text', { x: x(i), y: height - 5, class: 'pc-axis', 'text-anchor': f === 0 ? 'start' : f === 1 ? 'end' : 'middle' }, fmtTime.format(times[i])); }),
    series.map((sr) => (sr.area ? s('path', { d: area(sr.values), class: `mon-area ${sr.cls}` }) : s('path', { d: path(sr.values), class: `mon-line ${sr.cls}` }))));
  const cross = s('line', { y1: M.t, y2: M.t + H, class: 'pc-cross', visibility: 'hidden' });
  svg.append(cross);
  const tip = h('div', { class: 'pc-tip', hidden: true });
  const overlay = s('rect', { x: M.l, y: M.t, width: W, height: H, fill: 'transparent' });
  svg.append(overlay);
  overlay.addEventListener('pointermove', (evt) => {
    const box = svg.getBoundingClientRect();
    const px = ((evt.clientX - box.left) / box.width) * width;
    const i = Math.max(0, Math.min(n - 1, Math.round(((px - M.l) / W) * (n - 1))));
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
    fill(tip, h('b', {}, fmtTime.format(times[i])), series.map((sr) => h('span', {}, `${sr.label}: ${Number.isFinite(sr.values[i]) ? `${+sr.values[i].toFixed(1)}${unit}` : '—'}`)));
    tip.hidden = false;
    tip.style.left = `${Math.min(Math.max(0, (x(i) / width) * box.width + 12), box.width - 220)}px`;
    tip.style.top = '4px';
  });
  overlay.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); });
  return fill(wrap, svg, tip, h('p', { class: 'mon-key' }, series.map((sr) => [h('i', { class: `mk ${sr.cls}${sr.area ? ' a' : ''}` }), sr.label])));
}

function meter(title, value, sub, frac, cls = '') {
  return h('div', { class: `mon-meter ${cls}` },
    h('span', { class: 'mon-meter-t' }, title),
    h('b', {}, value),
    h('span', { class: 'mon-bar', 'aria-hidden': 'true' }, h('i', { style: `width:${Math.max(1, Math.min(100, (frac || 0) * 100))}%` })),
    h('span', { class: 'mon-meter-s' }, sub));
}

export function mountMonitor(body, ctx) {
  let v = null;
  let err = '';
  let width = 600;

  function findings() {
    if (!v.findings.length) return h('p', { class: 'mon-fine' }, 'Nothing to improve right now: no stalls, no failing sources, memory steady.');
    return h('ul', { class: 'mon-findings' }, v.findings.map((f) => h('li', { 'data-level': f.level },
      h('span', { class: 'chip' }, LEVEL[f.level] || f.level),
      h('b', {}, f.title),
      h('span', {}, f.text),
      f.action ? h('span', { class: 'quiet' }, `What to do: ${f.action}`) : null)));
  }

  // Vault OS against its share of the computer (Settings), and what the governor held back.
  function budgetBlock() {
    const g = v.governor;
    if (!g) return null;
    const b = g.budget;
    const m = (title, value, frac, lvl, sub) => meter(title, value, sub, frac, lvl === 'over' ? 'bad' : lvl === 'near' ? 'near' : '');
    const p = g.probe;
    return h('section', { class: 'pane-sec mon-budget' },
      h('h3', {}, `Its share of this computer: ${b}%`, h('span', { class: `quiet mon-lvl mon-lvl--${g.level}` }, ` — ${SHARE[g.level] || g.level}`)),
      h('div', { class: 'mon-meters' },
        m('Processor, last minute', `${g.cpu.toFixed(1)}%`, g.cpu / b, g.levels.cpu, `server ${g.cpuSelf.toFixed(1)}%${g.cpuKids !== null ? ` + programs it started ${g.cpuKids.toFixed(1)}%` : ''}${g.cpuWindow !== null && g.cpuWindow !== undefined ? ` + window ${g.cpuWindow.toFixed(1)}%` : ''} · share ${b}%`),
        m('Memory', `${g.ramMB} MB`, g.ramPct / b, g.levels.ram, `${g.ramPct.toFixed(1)}% of ${gb(g.totalMB)}: server ${g.rssMB} MB${g.kidsMB !== null ? ` + programs ${g.kidsMB} MB` : ''}${g.windowMB ? ` + window ${g.windowMB} MB` : ''} · share ${b}%`),
        m('Graphics card', g.gpu === null ? '—' : `${g.gpu.toFixed(1)}%`, (g.gpu || 0) / b, g.levels.gpu, g.gpu === null ? 'first reading within a minute' : `its own · the card in all ${g.gpuAll === null ? '—' : `${Math.round(g.gpuAll)}%`} · share ${b}%`)),
      h('p', { class: 'mon-text' }, `When the last minute goes over ${b}%, background work waits: the market news search, the news refresh and the market signals (at most four and three times in a row, so nothing goes stale for long), scheduled agents and the learner. The learner uses at most ${g.learnerThreads} of ${g.cores} threads. Priority: ${g.priority}. What you start by hand never waits. Change the share in Settings.`),
      g.deferred.length ? h('table', { class: 'mon-table' },
        h('thead', {}, h('tr', {}, ['Held back', 'Times', 'Last', 'Ran anyway'].map((t) => h('th', {}, t)))),
        h('tbody', {}, g.deferred.map((d) => h('tr', {}, h('td', {}, d.name), h('td', { class: 'n' }, String(d.n)), h('td', {}, d.lastAt ? timeAgo(d.lastAt) : '—'), h('td', { class: 'n' }, String(d.ranOver))))))
        : h('p', { class: 'mon-text quiet' }, 'Nothing has had to wait since Vault OS started.'),
      g.events.length ? h('p', { class: 'mon-text' }, h('b', {}, 'Changes: '), g.events.slice(0, 5).map((e) => `${hourFmt.format(e.at)} ${e.from} → ${e.to} (processor ${e.cpu.toFixed(1)}%)`).join(' · ')) : null,
      h('p', { class: 'src' }, p ? `Programs it started and graphics: read ${timeAgo(p.at)} by a short PowerShell probe (${ms(p.ms)}, ${p.cpuMs ? `${ms(p.cpuMs)} of processor` : ''}${p.mb ? `, ${p.mb} MB while it runs` : ''}), every 5 minutes — every minute while this window is open or Claude is working. ` : 'The first reading of the programs it started comes within a minute. ',
        g.gpuNote));
  }

  // What used the most processor time, and what the server holds in memory.
  function usesBlock() {
    const by = v.cpuBy;
    const g = v.governor;
    const table = (title, x) => h('div', {},
      h('h4', {}, title, h('span', { class: 'quiet' }, ` — ${mins(x.total)} in all`)),
      x.rows.length ? h('table', { class: 'mon-table' },
        h('tbody', {}, x.rows.slice(0, 8).map((r) => h('tr', {},
          h('td', {}, r.name), h('td', { class: 'n' }, mins(r.sec)),
          h('td', { class: 'mon-share' }, h('span', { class: 'mon-bar' }, h('i', { style: `width:${Math.max(1, r.share * 100)}%` })), ` ${Math.round(r.share * 100)}%`))))) : h('p', { class: 'quiet' }, 'Nothing measured yet.'));
    return h('section', { class: 'pane-sec' },
      h('h3', {}, 'What uses the most', h('span', { class: 'quiet' }, ' — processor time, as minutes of one thread')),
      by ? h('div', { class: 'mon-two' }, table('Today', by.today), table(`Last ${Math.min(7, by.days)} days`, by.week)) : null,
      h('p', { class: 'src' }, 'Each piece of the server’s work is measured from its start to its end (worker threads included; work that overlaps counts the shared time in each). The rest of the server’s time is “other”. Programs it started (Claude sessions, samplers) are measured by the probe.'),
      v.holders && v.holders.length ? [h('h4', {}, `Held in the server’s memory (${v.heapMB} MB of script memory)`),
        h('ul', { class: 'mon-facts' }, v.holders.map((x) => h('li', {}, `${x.text} — about ${x.approxMB} MB (estimate)`)))] : null,
      g && g.probe && g.probe.kids.length ? [h('h4', {}, 'Programs it started, now'),
        h('ul', { class: 'mon-facts' }, g.probe.kids.map((k) => h('li', {}, `${k.name} (${k.pid}): ${k.mb} MB, ${k.cpu}% of the processor`)))] : null);
  }

  function draw() {
    if (!v) { fill(body, h('p', { class: 'empty' }, err || 'Reading the monitor…')); return; }
    const now = v.now || {};
    const threads = v.cores;
    const budgetThreads = Math.max(1, Math.round((threads * v.budget) / 100));
    const gpu = v.gpu;
    const live = v.live;
    const day = v.day;
    const lr = v.learner || {};
    const mem = v.memory || {};
    const client = v.client;
    const lt = client ? client.longTasks.filter((t) => Date.now() - t.at < 15 * 60e3) : [];
    fill(body,
      h('div', { class: 'mon-meters' },
        // The whole of Vault OS, as the governor counts it: server + programs it started + window.
        meter('Processor', `${((now.cpu ?? 0) + (now.kids || 0)).toFixed(1)}%`, `Vault OS now (server ${(now.cpu ?? 0).toFixed(1)}%${now.kids ? ` + window and programs ${now.kids.toFixed(1)}%` : ''}) · your computer ${now.pcCpu != null ? `${Math.round(now.pcCpu)}%` : '—'} of ${threads} threads`, (now.pcCpu || 0) / 100, 'cpu'),
        meter('Memory', now.rss != null ? `${now.rss + (now.kidsMB || 0)} MB` : '—', `Vault OS (server ${now.rss ?? '—'} MB${now.kidsMB ? ` + ${v.governor && v.governor.windowOwn ? 'window and programs' : 'programs'} ${now.kidsMB} MB` : ''}${!(v.governor && v.governor.windowOwn) && client && client.heapMB ? ` + window script ${Math.round(client.heapMB)} MB` : ''}) · computer ${now.pcUsed ? `${gb(now.pcUsed)} of ${gb(now.pcTotal)}` : '—'}`, now.pcUsed / now.pcTotal, 'mem'),
        meter('Graphics card', gpu ? `${Math.round(gpu.util)}%` : '—', gpu ? `${gpu.name} · ${gb(gpu.memUsed)} of ${gb(gpu.memTotal)} · ${gpu.temp} °C (all programs)` : 'No reading (needs an NVIDIA card with nvidia-smi)', gpu ? gpu.util / 100 : 0, 'gpu'),
        meter('Server reaction', ms(now.loop), `the slowest 1% of moments in the last 5 s waited this long${now.loopMax ? `; longest ${ms(now.loopMax)}` : ''}`, Math.min(1, (now.loop || 0) / 200), (now.loop || 0) > 100 ? 'bad' : '')),
      h('section', { class: 'pane-sec' }, h('h3', {}, 'What to improve'), findings()),
      h('section', { class: 'pane-sec mon-two' },
        h('div', {},
          h('h3', {}, 'Processor, last 20 minutes', h('span', { class: 'quiet' }, ' — % of the whole computer')),
          lineChart({ width, series: [{ values: live.map((x) => x.pcCpu), cls: 'pc', label: 'Your computer', area: true }, { values: live.map((x) => x.cpu), cls: 'vos', label: 'Vault OS' }], times: live.map((x) => x.at), max: 10, unit: '%', fmtTime: timeFmt })),
        h('div', {},
          h('h3', {}, 'Vault OS memory, last 20 minutes', h('span', { class: 'quiet' }, ' — MB')),
          lineChart({ width, series: [{ values: live.map((x) => x.rss), cls: 'vos', label: 'Server' }, { values: live.map((x) => x.win), cls: 'wmem', label: 'Window (script memory)' }], times: live.map((x) => x.at), max: 100, unit: ' MB', fmtTime: timeFmt }))),
      h('section', { class: 'pane-sec' },
        h('h3', {}, 'The last 24 hours', h('span', { class: 'quiet' }, ' — minute averages; Vault OS at its busiest moment of each minute')),
        lineChart({ width: Math.max(width * 2 + 24, 320), height: 130, series: [{ values: day.map((x) => x.pcCpu), cls: 'pc', label: 'Your computer', area: true }, { values: day.map((x) => x.cpuMax), cls: 'vos', label: 'Vault OS (busiest)' }, { values: day.map((x) => x.gpu), cls: 'gpu', label: 'Graphics card' }], times: day.map((x) => x.at), max: 10, unit: '%' })),
      budgetBlock(),
      h('section', { class: 'pane-sec' },
        h('h3', {}, 'Use against its share, last 30 days', h('span', { class: 'quiet' }, ' — hour averages, % of the whole computer')),
        lineChart({ width: Math.max(width * 2 + 24, 320), height: 140, series: [
          { values: (v.hours || []).map((x) => x.total ?? x.cpu), cls: 'vos', label: 'Processor (server + programs it started)' },
          { values: (v.hours || []).map((x) => (Number.isFinite(x.ram) ? (x.ram / v.totalMB) * 100 : null)), cls: 'wmem', label: 'Memory' },
          { values: (v.hours || []).map((x) => x.vgpu), cls: 'gpu', label: 'Graphics (its own)' },
          { values: (v.hours || []).map(() => v.budget), cls: 'budget', label: `Share (${v.budget}%)` },
        ], times: (v.hours || []).map((x) => x.at), max: v.budget, unit: '%', fmtTime: dayFmt })),
      usesBlock(),
      h('section', { class: 'pane-sec' },
        h('h3', {}, 'The learner'),
        h('p', { class: 'mon-text' }, `It may use ${budgetThreads} of ${threads} processor threads (${v.budget}%) for the minutes it learns each morning, and waits while your computer is busy (over 75%), short of memory (under 1.5 GB free) or Vault OS is over its share.`),
        h('p', { class: 'mon-text' }, lr.running ? `Learning now${lr.progress ? `: ${lr.progress.stage}${lr.progress.total ? ` ${lr.progress.done} of ${lr.progress.total}` : ''}` : ''}.`
          : lr.at ? `Last learned ${timeAgo(lr.at)}${lr.ms ? ` in ${ms(lr.ms)}` : ''}${lr.lastRun && lr.lastRun.peakCpu ? `, at most ${lr.lastRun.peakCpu.toFixed(1)}% of the processor` : ''}${lr.workers ? ` with ${plural(lr.workers, 'thread')}` : ''}.` : 'The learner has not run yet.'),
        v.active.length ? h('p', { class: 'mon-text' }, h('b', {}, 'Working on now: '), v.active.map((a) => `${a.name} (${ms(Date.now() - a.since)})`).join(', ')) : h('p', { class: 'mon-text quiet' }, 'Nothing running right now.')),
      h('section', { class: 'pane-sec' },
        h('h3', {}, 'Background work'),
        h('table', { class: 'mon-table' },
          h('thead', {}, h('tr', {}, ['Work', 'Runs', 'Average', 'Slowest', 'Last', 'Failed'].map((t) => h('th', {}, t)))),
          h('tbody', {}, v.ops.slice(0, 14).map((o) => h('tr', { class: o.errors ? 'bad' : null, title: o.lastError || null },
            h('td', {}, o.name), h('td', { class: 'n' }, String(o.n)), h('td', { class: 'n' }, ms(o.avg)), h('td', { class: 'n' }, ms(o.max)), h('td', {}, o.lastAt ? timeAgo(o.lastAt) : '—'), h('td', { class: 'n' }, String(o.errors))))))),
      h('section', { class: 'pane-sec' },
        h('h3', {}, 'Sources on the internet', h('span', { class: 'quiet' }, ' — since Vault OS started, at most a day')),
        h('table', { class: 'mon-table' },
          h('thead', {}, h('tr', {}, ['Source', 'Last hour', 'Day', 'Average', 'Slowest 5%', 'Failed (day)', 'Last failure'].map((t) => h('th', {}, t)))),
          h('tbody', {}, v.hosts.slice(0, 18).map((x) => h('tr', { class: x.hour >= 3 && x.errors / x.hour >= 0.25 ? 'bad' : null },
            h('td', {}, x.host), h('td', { class: 'n' }, String(x.hour)), h('td', { class: 'n' }, String(x.day)), h('td', { class: 'n' }, ms(x.avg)), h('td', { class: 'n' }, ms(x.p95)), h('td', { class: 'n' }, String(x.dayErrors)),
            h('td', { class: 'quiet' }, x.lastError ? `${x.lastError.text}, ${timeAgo(x.lastError.at)}` : '')))))),
      h('section', { class: 'pane-sec mon-two' },
        h('div', {},
          h('h3', {}, 'Answers to the window'),
          h('table', { class: 'mon-table' },
            h('thead', {}, h('tr', {}, ['Route', 'Asked', 'Average', 'Slowest'].map((t) => h('th', {}, t)))),
            h('tbody', {}, v.routes.map((r) => h('tr', { class: r.avg > 1500 ? 'bad' : null }, h('td', {}, r.route), h('td', { class: 'n' }, String(r.n)), h('td', { class: 'n' }, ms(r.avg)), h('td', { class: 'n' }, ms(r.max))))))),
        h('div', {},
          h('h3', {}, 'This window'),
          client ? h('ul', { class: 'mon-facts' },
            h('li', {}, `Script memory ${client.heapMB != null ? `${Math.round(client.heapMB)} MB` : '—'}${client.heapLimitMB ? ` of ${Math.round(client.heapLimitMB)} MB allowed` : ''}`),
            h('li', {}, `${client.dom != null ? client.dom.toLocaleString('en-GB') : '—'} page elements; ${plural(client.windows.length, 'window')} open`),
            h('li', {}, client.fps != null ? `${Math.round(client.fps)} frames a second while this window is open` : 'Frame rate: measuring…'),
            h('li', { class: lt.length >= 3 ? 'bad' : null }, lt.length ? `Froze ${plural(lt.length, 'time')} in 15 minutes; longest ${ms(Math.max(...lt.map((t) => t.ms)))}` : 'No freezes in the last 15 minutes')) : h('p', { class: 'quiet' }, 'The window reports in a few seconds.'),
          v.stalls.length ? [h('h4', {}, 'When the server stalled'), h('ul', { class: 'mon-facts' }, v.stalls.slice(0, 5).map((st) => h('li', {}, `${hourFmt.format(st.at)} — ${ms(st.ms)}${st.ops.length ? ` while: ${st.ops.join(', ')}` : ''}`)))] : null)),
      h('section', { class: 'pane-sec mon-two' },
        h('div', {},
          h('h3', {}, 'Your computer', h('span', { class: 'quiet' }, ' — the programs using the most')),
          v.pc ? h('div', { class: 'mon-procs' },
            h('div', {}, h('h4', {}, 'Memory'), h('ol', {}, v.pc.mem.map((p) => h('li', {}, h('span', {}, `${p.name}${p.n > 1 ? ` (${p.n})` : ''}`), h('b', {}, p.mb >= 1024 ? gb(p.mb) : `${p.mb} MB`))))),
            h('div', {}, h('h4', {}, 'Processor'), h('ol', {}, v.pc.cpu.map((p) => h('li', {}, h('span', {}, `${p.name}${p.n > 1 ? ` (${p.n})` : ''}`), h('b', {}, `${p.cpu}%`))))))
            : h('p', { class: 'quiet' }, 'Reading the programs… (only while this window is open)'),
          h('p', { class: 'src' }, `${v.cpuModel} · ${threads} threads · ${gb(v.totalMB)} memory. Read every 5 seconds while this window is open; nothing leaves this computer.`)),
        h('div', {},
          h('h3', {}, 'Market memory'),
          h('ul', { class: 'mon-facts' },
            mem.prices ? h('li', {}, `${mem.prices.bars.toLocaleString('en-GB')} days of prices for ${mem.prices.symbols} instruments (${(mem.prices.bytes / 1048576).toFixed(0)} MB)`) : null,
            mem.events ? h('li', {}, `${mem.events.events.toLocaleString('en-GB')} headlines saved for ${mem.events.symbols} instruments`) : null,
            mem.collector ? h('li', {}, `Last ${mem.collector.months} months filled in: ${mem.collector.done} of ${mem.collector.total} searches${mem.collector.blockedUntil ? ' (paused: Google asked to slow down)' : ''}; today’s round ${mem.collector.roundDone} of ${mem.collector.instruments}`) : null,
            mem.archive ? h('li', {}, `${mem.archive.headlines.toLocaleString('en-GB')} headlines in the archive${mem.archive.since ? ` since ${mem.archive.since}` : ''}`) : null,
            mem.community ? h('li', {}, `Community mood saved for ${plural(mem.community.days, 'day')}`) : null,
            h('li', {}, `Vault OS data on disk: ${v.dataMB} MB${v.edgeMB ? ` · the window’s own Edge profile (its browser cache): ${v.edgeMB} MB` : ''}`)))),
      h('p', { class: 'src' }, `Running since ${timeAgo(v.since)} · ${plural(v.sse, 'window')} connected · updated ${timeFmt.format(v.at)}.`));
  }

  async function load() {
    try { v = await getJson('/api/monitor'); err = ''; } catch (e) { err = e.message; }
    draw();
  }
  const watch = () => post('/api/monitor/watch').catch(() => {});

  // The live charts move with every 5-second sample between full reloads.
  const offLive = ctx.store.on('monitorLive', (sample) => {
    if (!v || !sample) return;
    if (!v.live.length || sample.at > v.live[v.live.length - 1].at) {
      v.live.push({ at: sample.at, cpu: sample.cpu, pcCpu: sample.pcCpu, rss: sample.rss, pcUsed: sample.pcUsed, gpu: sample.gpu, loop: sample.loop, win: v.live.length ? v.live[v.live.length - 1].win : null });
      if (v.live.length > 240) v.live.shift();
      v.now = { ...v.now, ...sample };
    }
  });
  const ro = new ResizeObserver(() => {
    const w = Math.max(280, Math.floor((body.clientWidth - 60) / (body.clientWidth > 980 ? 2 : 1)));
    if (Math.abs(w - width) > 8) { width = w; draw(); }
  });
  ro.observe(body);
  setFpsWatch(true);
  watch();
  load();
  const t1 = setInterval(load, 10e3);
  const t2 = setInterval(watch, 20e3);
  return { unmount() { clearInterval(t1); clearInterval(t2); offLive(); ro.disconnect(); setFpsWatch(false); } };
}
