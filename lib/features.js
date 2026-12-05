'use strict';
// What the learner looks at for one instrument on each trading day, worked out
// only from what was known by that day's close: the trend (price against its
// averages), momentum, money flow and unusual volume (from price and volume),
// where it sits in its 52-week range, how jumpy it is against usual, and the
// tone and amount of its headlines. learn-worker.js uses every day of history
// to learn; learn.js uses the last day to predict.

const DAY = 864e5;
const HORIZON = 5; // trading sessions ahead
const WARMUP = 252; // a year of history before the first usable day

const FEATURES = [
  { id: 'ma20', part: 'trend', up: 'price above its 20-day average', down: 'price below its 20-day average' },
  { id: 'ma50', part: 'trend', up: 'price above its 50-day average', down: 'price below its 50-day average' },
  { id: 'ma200', part: 'trend', up: 'price above its 200-day average', down: 'price below its 200-day average' },
  { id: 'mom5', part: 'momentum', up: 'rose over the last 5 sessions', down: 'fell over the last 5 sessions' },
  { id: 'mom20', part: 'momentum', up: 'rose over the last 20 sessions', down: 'fell over the last 20 sessions' },
  { id: 'flow', part: 'flow', up: 'money flowing in (closes near the highs on volume)', down: 'money flowing out (closes near the lows on volume)' },
  { id: 'surge', part: 'flow', up: 'heavy volume on an up day', down: 'heavy volume on a down day' },
  { id: 'range', part: 'levels', up: 'in the upper half of its 52-week range', down: 'in the lower half of its 52-week range' },
  { id: 'vol', part: 'risk', up: 'more jumpy than usual', down: 'calmer than usual' },
  { id: 'news', part: 'news', up: 'good headlines in the last 3 days', down: 'bad headlines in the last 3 days' },
  { id: 'newsN', part: 'news', up: 'much in the news', down: 'little in the news' },
];
const D = FEATURES.length;
const IMPACT = { positive: 1, negative: -1, neutral: 0 };
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

// When a daily bar's price was final. Yahoo stamps a daily bar with the
// session's opening time; shares and futures close in the local afternoon,
// currencies and crypto trade around the clock.
function closeTime(t, kind, off) {
  if (kind === 'crypto' || kind === 'forex') return t + DAY;
  const localMidnight = Math.floor((t + off * 1000) / DAY) * DAY - off * 1000;
  return localMidnight + 16 * 3600e3;
}

// bars: [[t, o, h, l, c, v]] oldest first; events: [{ at, impact, method }] oldest first.
// from: the first row to fill (rows before it are left empty, to save time when
// only the last day is wanted). Returns flat arrays: X is n×D, row-major.
function build(bars, events, { kind = 'stock', off = 0, from = WARMUP } = {}) {
  const n = bars.length;
  const X = new Float64Array(n * D);
  const y = new Int8Array(n).fill(-1);
  const r = new Float64Array(n).fill(NaN);
  const vol = new Float64Array(n).fill(NaN);
  const ok = new Uint8Array(n);
  const t = new Float64Array(n);
  const c = new Float64Array(n);
  for (let i = 0; i < n; i++) { t[i] = bars[i][0]; c[i] = bars[i][4]; }
  const hasVol = bars.filter((b) => b[5] > 0).length > n * 0.6;

  // Rolling sums.
  let s20 = 0, q20 = 0, s250 = 0, q250 = 0; // log returns
  let m20 = 0, m50 = 0, m200 = 0; // closes
  let mfv20 = 0, v20 = 0, vcount20 = 0, v50 = 0; // money flow, volume
  const lr = new Float64Array(n);
  const mfv = new Float64Array(n);
  let ev0 = 0; // first event still inside the 3-day window
  let ev1 = 0; // first event after the close
  const start = Math.max(1, Math.min(from, n));

  for (let i = 0; i < n; i++) {
    const [ , , hi, lo, cl, v] = bars[i];
    lr[i] = i ? Math.log(cl / c[i - 1]) : 0;
    mfv[i] = hi > lo ? (((cl - lo) - (hi - cl)) / (hi - lo)) * v : 0;
    if (i) { s20 += lr[i]; q20 += lr[i] * lr[i]; s250 += lr[i]; q250 += lr[i] * lr[i]; }
    if (i > 20) { s20 -= lr[i - 20]; q20 -= lr[i - 20] * lr[i - 20]; }
    if (i > 250) { s250 -= lr[i - 250]; q250 -= lr[i - 250] * lr[i - 250]; }
    m20 += cl; m50 += cl; m200 += cl;
    if (i >= 20) m20 -= c[i - 20];
    if (i >= 50) m50 -= c[i - 50];
    if (i >= 200) m200 -= c[i - 200];
    mfv20 += mfv[i]; v20 += v; vcount20 += v > 0 ? 1 : 0;
    if (i >= 20) { mfv20 -= mfv[i - 20]; v20 -= bars[i - 20][5]; vcount20 -= bars[i - 20][5] > 0 ? 1 : 0; }
    // v50 = the 50 sessions before this one
    if (i >= 1) v50 += bars[i - 1][5];
    if (i >= 51) v50 -= bars[i - 51][5];

    if (i < start || i < 21) continue;
    const k20 = Math.min(20, i);
    const sd20 = Math.sqrt(Math.max(0, q20 / k20 - (s20 / k20) ** 2));
    const k250 = Math.min(250, i);
    const sd250 = Math.sqrt(Math.max(0, q250 / k250 - (s250 / k250) ** 2));
    vol[i] = sd20;
    if (i + HORIZON < n) { r[i] = Math.log(c[i + HORIZON] / cl); y[i] = r[i] > 0 ? 1 : 0; }
    if (i < 200 || !(sd20 > 0) || !(sd250 > 0)) continue;

    const row = i * D;
    X[row] = clamp((cl / (m20 / 20) - 1) / sd20, -8, 8);
    X[row + 1] = clamp((cl / (m50 / 50) - 1) / sd20, -12, 12);
    X[row + 2] = clamp((cl / (m200 / 200) - 1) / sd20, -25, 25);
    X[row + 3] = clamp(Math.log(cl / c[i - 5]) / (sd20 * Math.sqrt(5)), -5, 5);
    X[row + 4] = clamp(Math.log(cl / c[i - 20]) / (sd20 * Math.sqrt(20)), -5, 5);
    X[row + 5] = hasVol && vcount20 >= 16 && v20 > 0 ? clamp(mfv20 / v20, -1, 1) : 0;
    X[row + 6] = hasVol && v50 > 0 && v > 0 ? clamp(Math.sign(lr[i]) * Math.log(v / (v50 / 50)), -3, 3) : 0;
    let hi52 = -Infinity;
    let lo52 = Infinity;
    for (let j = Math.max(0, i - 251); j <= i; j++) { if (bars[j][2] > hi52) hi52 = bars[j][2]; if (bars[j][3] < lo52) lo52 = bars[j][3]; }
    X[row + 7] = hi52 > lo52 ? clamp((cl - lo52) / (hi52 - lo52) - 0.5, -0.5, 0.5) : 0;
    X[row + 8] = clamp(sd20 / sd250 - 1, -1, 3);

    // Headlines known by this session's close, from the three days before it.
    const close = closeTime(t[i], kind, off);
    while (ev1 < events.length && events[ev1].at <= close) ev1++;
    while (ev0 < ev1 && events[ev0].at <= close - 3 * DAY) ev0++;
    let sum = 0;
    let w = 0;
    for (let j = ev0; j < ev1; j++) {
      const e = events[j];
      const wt = (e.method === 'claude' ? 1 : 0.6) * Math.exp(-(close - e.at) / (2 * DAY));
      sum += (IMPACT[e.impact] || 0) * wt;
      w += wt;
    }
    X[row + 9] = w ? clamp(sum / w, -1, 1) : 0;
    X[row + 10] = Math.log1p(ev1 - ev0);
    ok[i] = 1;
  }
  return { n, D, X, y, r, vol, ok, t, c };
}

// Quantiles of the 5-session moves, in units of the volatility at the time, so
// the range scales with how jumpy the instrument is now.
function bandQuantiles(f, qs = [0.1, 0.5, 0.9]) {
  const z = [];
  for (let i = 0; i < f.n; i++) if (f.ok[i] && Number.isFinite(f.r[i]) && f.vol[i] > 0) z.push(f.r[i] / (f.vol[i] * Math.sqrt(HORIZON)));
  if (z.length < 100) return null;
  z.sort((a, b) => a - b);
  return qs.map((q) => z[Math.min(z.length - 1, Math.floor(q * z.length))]);
}

const sigmoid = (x) => 1 / (1 + Math.exp(-x));

// p(up) for one row with a trained model { w (bias first), mean, std }; and each
// feature's push on the log-odds (positive = towards up).
function score(model, X, row) {
  let z = model.w[0];
  const contrib = new Array(D);
  for (let j = 0; j < D; j++) {
    const xs = (X[row * D + j] - model.mean[j]) / (model.std[j] || 1);
    contrib[j] = model.w[j + 1] * xs;
    z += contrib[j];
  }
  return { p: sigmoid(z), contrib };
}

module.exports = { FEATURES, D, HORIZON, WARMUP, DAY, build, bandQuantiles, closeTime, score, sigmoid };
