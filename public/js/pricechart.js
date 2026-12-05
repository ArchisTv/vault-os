// A price chart for one instrument, drawn as SVG: the price, its 20- and 50-day
// averages, the key levels (support, resistance), volume, and a marker for the
// headlines that named it on each day, coloured by their impact (blue good, red
// bad, grey neutral) and larger when there were more. With a forecast, a fan
// after the last price shows the likely range over the next sessions.
// Hovering shows the date, the price and any headline at that point, with where
// the price went since.

import { h, s, fill } from './util.js';

const fmtPrice = (v) => {
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  const d = a < 1 ? 4 : a < 10 ? 3 : a < 1000 ? 2 : 0;
  return v.toLocaleString('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d });
};
const fmtPct = (v) => (Number.isFinite(v) ? `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}%` : '—');
const dayFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
const dayYearFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const hourFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const IMPACT_FILL = { positive: 'var(--pos)', negative: 'var(--neg)', neutral: 'var(--ink-3)' };

// "Nice" grid steps for the price axis.
function ticks(lo, hi, n = 4) {
  const span = hi - lo || Math.abs(hi) || 1;
  const raw = span / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((x) => span / x <= n + 1) || 10 * mag;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(v);
  return out;
}

export { fmtPrice, fmtPct };

export function priceChart(d, { width = 800, height = 340, forecast = null } = {}) {
  const pts = d.points || [];
  const wrap = h('div', { class: 'pchart' });
  if (pts.length < 2) return fill(wrap, h('p', { class: 'empty' }, 'No price history for this range.'));
  const hasVol = pts.some((p) => p.v > 0);
  const M = { l: 8, r: 70, t: 10, b: 24 };
  const volH = hasVol ? Math.round(height * 0.16) : 0;
  const plotW = width - M.l - M.r;
  const plotH = height - M.t - M.b - volH - (hasVol ? 6 : 0);
  const n = pts.length;
  // A forecast takes a few more slots on the right, one per session ahead.
  const ahead = forecast && Number.isFinite(forecast.lo) && Number.isFinite(forecast.hi) ? Math.max(3, Math.round(forecast.steps * Math.max(1, n / 60))) : 0;
  const slots = n - 1 + ahead;
  const x = (i) => M.l + (slots <= 0 ? plotW / 2 : (i / slots) * plotW);

  // Price range: the bars, plus the key levels that sit near them, plus the forecast.
  let lo = Math.min(...pts.map((p) => p.l));
  let hi = Math.max(...pts.map((p) => p.h));
  if (ahead) { lo = Math.min(lo, forecast.lo); hi = Math.max(hi, forecast.hi); }
  const span0 = hi - lo || hi * 0.02 || 1;
  const levels = [];
  for (const [key, label, color] of [['resistance', 'Resistance', 'var(--neg)'], ['support', 'Support', 'var(--pos)']]) {
    const v = d.levels && d.levels[key] && d.levels[key].v;
    if (Number.isFinite(v) && v > lo - span0 * 0.25 && v < hi + span0 * 0.25) { levels.push({ v, label, color }); lo = Math.min(lo, v); hi = Math.max(hi, v); }
  }
  const pad = (hi - lo || span0) * 0.06;
  lo -= pad;
  hi += pad;
  const y = (v) => M.t + (1 - (v - lo) / (hi - lo)) * plotH;
  const volTop = M.t + plotH + 6;
  const maxV = hasVol ? Math.max(...pts.map((p) => p.v)) || 1 : 1;

  const line = (arr) => {
    let dStr = '';
    arr.forEach((v, i) => { if (Number.isFinite(v)) dStr += `${dStr && Number.isFinite(arr[i - 1]) ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`; });
    return dStr;
  };
  const closes = pts.map((p) => p.c);
  const hourly = d.interval === '1h';
  const span = pts[n - 1].t - pts[0].t;
  const dateLabel = (t) => (hourly ? hourFmt.format(t) : span > 300 * 864e5 ? dayYearFmt.format(t) : dayFmt.format(t));

  // Headlines placed on the bar at (or just before) their time; one marker per bar.
  const marks = [];
  for (const e of d.events || []) {
    let lo2 = 0;
    let hi2 = n - 1;
    let idx = -1;
    while (lo2 <= hi2) { const mid = (lo2 + hi2) >> 1; if (pts[mid].t <= e.at) { idx = mid; lo2 = mid + 1; } else hi2 = mid - 1; }
    if (idx >= 0) marks.push({ ...e, idx });
  }
  const perBar = new Map();
  for (const m of marks) {
    const g = perBar.get(m.idx) || { idx: m.idx, n: 0, positive: 0, negative: 0, neutral: 0 };
    g.n++;
    g[m.impact] = (g[m.impact] || 0) + 1;
    perBar.set(m.idx, g);
  }
  // A day's marker takes the colour of whichever is more common, good or bad news; grey when even.
  const groups = [...perBar.values()].map((g) => ({ ...g, impact: g.positive > g.negative ? 'positive' : g.negative > g.positive ? 'negative' : 'neutral' }));

  const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img', 'aria-label': `${d.name} price, ${dateLabel(pts[0].t)} to ${dateLabel(pts[n - 1].t)}: ${fmtPrice(pts[0].c)} to ${fmtPrice(pts[n - 1].c)} ${d.currency || ''}. ${marks.length} headlines marked.` },
    // Price grid and labels.
    ticks(lo, hi).map((v) => [
      s('line', { x1: M.l, x2: M.l + plotW, y1: y(v), y2: y(v), class: 'pc-grid' }),
      s('text', { x: width - M.r + 6, y: y(v) + 4, class: 'pc-axis' }, fmtPrice(v)),
    ]),
    // Date labels.
    [0, 0.25, 0.5, 0.75, 1].map((f) => {
      const i = Math.round(f * (n - 1));
      return s('text', { x: x(i), y: height - 6, class: 'pc-axis', 'text-anchor': f === 0 ? 'start' : f === 1 ? 'end' : 'middle' }, dateLabel(pts[i].t));
    }),
    // Volume.
    hasVol ? pts.map((p, i) => s('rect', { x: x(i) - Math.max(1, plotW / (slots + 1) / 2 - 0.5), y: volTop + volH - (p.v / maxV) * volH, width: Math.max(1, plotW / (slots + 1) - 1), height: (p.v / maxV) * volH, class: 'pc-vol' })) : null,
    // Key levels.
    levels.map((L) => [
      s('line', { x1: M.l, x2: M.l + plotW, y1: y(L.v), y2: y(L.v), stroke: L.color, class: 'pc-level' }),
      s('text', { x: M.l + plotW - 4, y: y(L.v) - 4, 'text-anchor': 'end', fill: L.color, class: 'pc-level-t' }, `${L.label} ${fmtPrice(L.v)}`),
    ]),
    // Averages and price.
    d.ma50 && d.ma50.length === n ? s('path', { d: line(d.ma50), class: 'pc-ma50' }) : null,
    d.ma20 && d.ma20.length === n ? s('path', { d: line(d.ma20), class: 'pc-ma20' }) : null,
    s('path', { d: line(closes), class: 'pc-price' }),
    // The likely range over the next sessions: a fan from the last price, its middle dashed.
    ahead ? (() => {
      const x0 = x(n - 1);
      const x1 = x(slots);
      const y0 = y(Number.isFinite(forecast.from) ? forecast.from : closes[n - 1]);
      return [
        s('path', { d: `M${x0.toFixed(1)},${y0.toFixed(1)}L${x1.toFixed(1)},${y(forecast.hi).toFixed(1)}L${x1.toFixed(1)},${y(forecast.lo).toFixed(1)}Z`, class: 'pc-cone' }),
        s('line', { x1: x0, y1: y0, x2: x1, y2: y(forecast.mid), class: 'pc-cone-mid' }),
        s('text', { x: x1 - 3, y: y(forecast.hi) - 4, 'text-anchor': 'end', class: 'pc-cone-t' }, fmtPrice(forecast.hi)),
        s('text', { x: x1 - 3, y: y(forecast.lo) + 13, 'text-anchor': 'end', class: 'pc-cone-t' }, fmtPrice(forecast.lo)),
      ];
    })() : null,
    // Headline markers: one per day, larger when more headlines named it.
    groups.map((g) => s('circle', { cx: x(g.idx), cy: y(pts[g.idx].c), r: Math.min(10, 4.5 + Math.log2(g.n) * 1.6), fill: IMPACT_FILL[g.impact] || IMPACT_FILL.neutral, class: 'pc-mark' })));

  // Hover: a crosshair and a read-out.
  const cross = s('line', { y1: M.t, y2: M.t + plotH, class: 'pc-cross', visibility: 'hidden' });
  const dot = s('circle', { r: 4, class: 'pc-dot', visibility: 'hidden' });
  svg.append(cross, dot);
  const tip = h('div', { class: 'pc-tip', hidden: true });
  const overlay = s('rect', { x: M.l, y: M.t, width: plotW, height: plotH + volH + 6, fill: 'transparent' });
  svg.append(overlay);
  const show = (evt) => {
    const box = svg.getBoundingClientRect();
    const px = ((evt.clientX - box.left) / box.width) * width;
    const i = Math.max(0, Math.min(n - 1, Math.round(((px - M.l) / plotW) * slots)));
    const p = pts[i];
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', x(i)); dot.setAttribute('cy', y(p.c)); dot.setAttribute('visibility', 'visible');
    const near = marks.filter((m) => Math.abs(m.idx - i) <= Math.max(0, Math.round(n / 120)));
    fill(tip,
      h('b', {}, hourly ? hourFmt.format(p.t) : dayYearFmt.format(p.t)),
      h('span', {}, `Close ${fmtPrice(p.c)} ${d.currency || ''}`),
      d.ma20 && Number.isFinite(d.ma20[i]) ? h('span', { class: 'quiet' }, `20-day avg ${fmtPrice(d.ma20[i])} · 50-day ${fmtPrice(d.ma50[i])}`) : null,
      hasVol ? h('span', { class: 'quiet' }, `Volume ${p.v.toLocaleString('en-GB')}`) : null,
      near.slice(0, 3).map((m) => h('span', { class: 'pc-tip-ev', 'data-impact': m.impact },
        `${m.impact === 'positive' ? 'Good' : m.impact === 'negative' ? 'Bad' : 'Neutral'} news: ${m.title}`,
        h('small', {}, ` — ${m.source}${Number.isFinite(m.changeSince) ? `; price since ${fmtPct(m.changeSince)}` : ''}`))));
    tip.hidden = false;
    const left = ((x(i) / width) * box.width);
    tip.style.left = `${Math.min(Math.max(0, left + 12), box.width - 280)}px`;
    tip.style.top = `${Math.max(0, ((y(p.c) / height) * box.height) - 20)}px`;
  };
  overlay.addEventListener('pointermove', show);
  overlay.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); });
  return fill(wrap, svg, tip);
}
