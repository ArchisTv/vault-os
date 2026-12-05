'use strict';
// Runs in a worker thread, so learning never makes the server slow to answer.
// Two kinds of task:
//   group — for one kind of instrument (shares, funds, currencies, crypto,
//     commodities): builds every trading day's features from the saved prices and
//     headlines, learns which of them came before a rise over the next five
//     sessions (logistic regression), tests that on each of the last three years
//     with a model that never saw them, then learns from all of it and predicts
//     each instrument's next five sessions. Also measures what good, bad and
//     neutral headlines did to each instrument's price by the next close.
//   words — learns which words in headlines came before a rise or a fall by the
//     next close (beyond the market's own move, for shares and funds), tested on
//     the newest fifth of the headlines.

const { parentPort } = require('worker_threads');
const fs = require('fs');
const path = require('path');
const F = require('./features');

const DAY = 864e5;
const D = F.D;
const safe = (sym) => String(sym).replace(/[^A-Za-z0-9.-]/g, (ch) => `_${ch.charCodeAt(0).toString(16)}`);
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

function load(dataDir, sym) {
  const rec = readJson(path.join(dataDir, 'history', 'prices', `${safe(sym)}.json`), null);
  const events = ((readJson(path.join(dataDir, 'history', 'events', `${safe(sym)}.json`), {}) || {}).events || []).filter((e) => Number.isFinite(e.at)).sort((a, b) => a.at - b.at);
  return { rec, events };
}

// ---- logistic regression (Newton's method with a light ridge) --------------------------------

function solve(A, b, n) {
  // Gaussian elimination with partial pivoting; A is n×n row-major (copied).
  const M = Float64Array.from(A);
  const x = Float64Array.from(b);
  for (let k = 0; k < n; k++) {
    let piv = k;
    for (let i = k + 1; i < n; i++) if (Math.abs(M[i * n + k]) > Math.abs(M[piv * n + k])) piv = i;
    if (piv !== k) {
      for (let j = 0; j < n; j++) { const t = M[k * n + j]; M[k * n + j] = M[piv * n + j]; M[piv * n + j] = t; }
      const t = x[k]; x[k] = x[piv]; x[piv] = t;
    }
    const d = M[k * n + k] || 1e-12;
    for (let i = k + 1; i < n; i++) {
      const f = M[i * n + k] / d;
      if (!f) continue;
      for (let j = k; j < n; j++) M[i * n + j] -= f * M[k * n + j];
      x[i] -= f * x[k];
    }
  }
  for (let k = n - 1; k >= 0; k--) {
    let s = x[k];
    for (let j = k + 1; j < n; j++) s -= M[k * n + j] * x[j];
    x[k] = s / (M[k * n + k] || 1e-12);
  }
  return x;
}

function train(X, y, idx) {
  const n = idx.length;
  const d = D + 1;
  const mean = new Float64Array(D);
  const sq = new Float64Array(D);
  for (let k = 0; k < n; k++) { const r = idx[k] * D; for (let j = 0; j < D; j++) { mean[j] += X[r + j]; sq[j] += X[r + j] * X[r + j]; } }
  const std = new Float64Array(D);
  for (let j = 0; j < D; j++) { mean[j] /= n; std[j] = Math.sqrt(Math.max(0, sq[j] / n - mean[j] * mean[j])) || 1; }
  const lambda = Math.max(1, 1e-4 * n);
  const w = new Float64Array(d);
  let ups = 0;
  for (let k = 0; k < n; k++) ups += y[idx[k]];
  const base = ups / n;
  w[0] = Math.log(Math.max(1e-6, base) / Math.max(1e-6, 1 - base));
  const xs = new Float64Array(d);
  xs[0] = 1;
  for (let it = 0; it < 30; it++) {
    const H = new Float64Array(d * d);
    const g = new Float64Array(d);
    for (let k = 0; k < n; k++) {
      const r = idx[k];
      for (let j = 0; j < D; j++) xs[j + 1] = (X[r * D + j] - mean[j]) / std[j];
      let z = 0;
      for (let j = 0; j < d; j++) z += w[j] * xs[j];
      const p = 1 / (1 + Math.exp(-z));
      const s = p * (1 - p);
      const e = y[r] - p;
      for (let a = 0; a < d; a++) {
        g[a] += e * xs[a];
        const sa = s * xs[a];
        for (let b = a; b < d; b++) H[a * d + b] += sa * xs[b];
      }
    }
    for (let a = 1; a < d; a++) { g[a] -= lambda * w[a]; H[a * d + a] += lambda; }
    for (let a = 0; a < d; a++) for (let b = 0; b < a; b++) H[a * d + b] = H[b * d + a];
    const step = solve(H, g, d);
    let mx = 0;
    for (let j = 0; j < d; j++) { w[j] += step[j]; mx = Math.max(mx, Math.abs(step[j])); }
    if (mx < 1e-7) break;
  }
  return { w: Array.from(w), mean: Array.from(mean), std: Array.from(std), base };
}

const BUCKETS = [0, 0.45, 0.5, 0.55, 0.6, 1.01];

function evaluate(model, X, y, idx, trainBase) {
  const n = idx.length;
  if (!n) return null;
  let right = 0, ups = 0, brier = 0, brierBase = 0, conf = 0, confRight = 0;
  const bk = BUCKETS.slice(0, -1).map((lo, i) => ({ lo, hi: BUCKETS[i + 1], n: 0, up: 0, p: 0 }));
  for (let k = 0; k < n; k++) {
    const r = idx[k];
    const { p } = F.score(model, X, r);
    const o = y[r];
    ups += o;
    if ((p >= 0.5 ? 1 : 0) === o) right++;
    brier += (p - o) ** 2;
    brierBase += (trainBase - o) ** 2;
    if (Math.abs(p - 0.5) >= 0.05) { conf++; if ((p >= 0.5 ? 1 : 0) === o) confRight++; }
    const b = bk.find((x) => p >= x.lo && p < x.hi);
    if (b) { b.n++; b.up += o; b.p += p; }
  }
  const baseRate = ups / n;
  const naive = trainBase >= 0.5 ? baseRate : 1 - baseRate;
  return {
    n,
    acc: right / n,
    baseRate,
    naive,
    brier: brier / n,
    brierBase: brierBase / n,
    skill: 1 - brier / brierBase,
    conf,
    confAcc: conf ? confRight / conf : null,
    buckets: bk.map((b) => ({ lo: b.lo, hi: Math.min(1, b.hi), n: b.n, up: b.n ? b.up / b.n : null, p: b.n ? b.p / b.n : null })),
  };
}

// The index of the last bar whose close came before time `at`.
function baseIndex(closes, at) {
  let lo = 0;
  let hi = closes.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (closes[mid] < at) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return best;
}

function newsStats(bars, events, kind, off) {
  if (!events.length) return null;
  const closes = bars.map((b) => F.closeTime(b[0], kind, off));
  const out = { n: 0, since: events[0].at, positive: { n: 0, up: 0, s1: 0, s5: 0, n5: 0 }, negative: { n: 0, up: 0, s1: 0, s5: 0, n5: 0 }, neutral: { n: 0, up: 0, s1: 0, s5: 0, n5: 0 } };
  for (const e of events) {
    const b = baseIndex(closes, e.at);
    if (b < 0 || b + 1 >= bars.length) continue;
    const g = out[e.impact] || out.neutral;
    const r1 = Math.log(bars[b + 1][4] / bars[b][4]);
    g.n++; out.n++;
    if (r1 > 0) g.up++;
    g.s1 += r1;
    if (b + 5 < bars.length) { g.s5 += Math.log(bars[b + 5][4] / bars[b][4]); g.n5++; }
  }
  const fin = (g) => ({ n: g.n, up: g.n ? g.up / g.n : null, avg1: g.n ? (Math.exp(g.s1 / g.n) - 1) * 100 : null, avg5: g.n5 ? (Math.exp(g.s5 / g.n5) - 1) * 100 : null });
  return { n: out.n, since: out.since, positive: fin(out.positive), negative: fin(out.negative), neutral: fin(out.neutral) };
}

function group({ kind, symbols, dataDir, testYears = 3 }) {
  const t0 = Date.now();
  const sets = [];
  let N = 0;
  for (const sym of symbols) {
    const { rec, events } = load(dataDir, sym);
    if (!rec || !Array.isArray(rec.bars) || rec.bars.length < F.WARMUP + 40) continue;
    const off = (rec.meta && rec.meta.gmtoffset) || 0;
    const f = F.build(rec.bars, events, { kind, off });
    let rows = 0;
    for (let i = 0; i < f.n; i++) if (f.ok[i] && f.y[i] >= 0) rows++;
    N += rows;
    sets.push({ sym, f, bars: rec.bars, events, off, rows });
  }
  if (N < 500) return { kind, n: N, symbols: sets.length, skipped: 'not enough history yet' };

  // One matrix for the whole kind.
  const X = new Float64Array(N * D);
  const y = new Int8Array(N);
  const t = new Float64Array(N);
  const owner = new Int32Array(N);
  let k = 0;
  sets.forEach((s, si) => {
    for (let i = 0; i < s.f.n; i++) {
      if (!s.f.ok[i] || s.f.y[i] < 0) continue;
      X.set(s.f.X.subarray(i * D, i * D + D), k * D);
      y[k] = s.f.y[i];
      t[k] = s.f.t[i];
      owner[k] = si;
      k++;
    }
  });
  let tEnd = 0;
  for (let i = 0; i < N; i++) if (t[i] > tEnd) tEnd = t[i];

  // Walk forward: each test year is predicted by a model trained only on what came before it.
  const folds = [];
  let lastFold = null;
  for (let yr = testYears; yr >= 1; yr--) {
    const testStart = tEnd - yr * 365 * DAY;
    const testEnd = tEnd - (yr - 1) * 365 * DAY;
    const trainIdx = [];
    const testIdx = [];
    for (let i = 0; i < N; i++) {
      if (t[i] < testStart - 8 * DAY) trainIdx.push(i);
      else if (t[i] >= testStart && (yr === 1 ? t[i] <= testEnd : t[i] < testEnd)) testIdx.push(i);
    }
    if (trainIdx.length < 500 || testIdx.length < 100) continue;
    const m = train(X, y, Int32Array.from(trainIdx));
    const ev = evaluate(m, X, y, Int32Array.from(testIdx), m.base);
    folds.push({ from: testStart, to: testEnd, train: trainIdx.length, ...ev });
    if (yr === 1) lastFold = { m, testIdx };
  }

  // Learn from everything, for today's predictions.
  const all = new Int32Array(N);
  for (let i = 0; i < N; i++) all[i] = i;
  const final = train(X, y, all);

  // Per instrument: today's prediction, its own record in the last test year, news stats.
  const per = {};
  const own = new Map();
  if (lastFold) {
    for (const r of lastFold.testIdx) {
      const si = owner[r];
      const { p } = F.score(lastFold.m, X, r);
      const o = own.get(si) || { n: 0, right: 0, conf: 0, confRight: 0 };
      o.n++;
      if ((p >= 0.5 ? 1 : 0) === y[r]) o.right++;
      if (Math.abs(p - 0.5) >= 0.05) { o.conf++; if ((p >= 0.5 ? 1 : 0) === y[r]) o.confRight++; }
      own.set(si, o);
    }
  }
  const kindNews = { positive: { n: 0, up: 0 }, negative: { n: 0, up: 0 }, neutral: { n: 0, up: 0 } };
  sets.forEach((s, si) => {
    const last = s.f.n - 1;
    const pred = s.f.ok[last] ? F.score(final, s.f.X, last) : null;
    const ns = newsStats(s.bars, s.events, kind, s.off);
    if (ns) for (const g of ['positive', 'negative', 'neutral']) { kindNews[g].n += ns[g].n; kindNews[g].up += (ns[g].up || 0) * ns[g].n; }
    const o = own.get(si);
    per[s.sym] = {
      p: pred ? Math.round(pred.p * 1000) / 1000 : null,
      band: F.bandQuantiles(s.f),
      vol: s.f.vol[last],
      lastT: s.f.t[last],
      lastC: s.f.c[last],
      rows: s.rows,
      record: o ? { n: o.n, acc: o.right / o.n, conf: o.conf, confAcc: o.conf ? o.confRight / o.conf : null } : null,
      news: ns,
    };
  });
  return {
    kind,
    n: N,
    symbols: sets.length,
    from: Math.min(...sets.map((s) => s.f.t[F.WARMUP] || s.f.t[0])),
    to: tEnd,
    folds,
    final,
    news: Object.fromEntries(Object.entries(kindNews).map(([g, v]) => [g, { n: v.n, up: v.n ? v.up / v.n : null }])),
    per,
    ms: Date.now() - t0,
  };
}

// ---- words in headlines ----------------------------------------------------------------------

const STOP = new Set(('the a an and or but of to in on at for from by with about after before over under into out up down off as is are was were be been '
  + 'it its this that these those he she they we you his her their our your not no new says said say will would could can may might has have had do '
  + 'does did than then there here who what when where why how all any more most other some such only own same so too very just also amid via per '
  + 'live update news today stock stocks shares share price prices market markets inc corp company year week day what why how report reports').split(' '));

function tokens(title, names) {
  const words = String(title).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').split(/[^\p{L}]+/u)
    .filter((w) => w.length >= 3 && !STOP.has(w) && !names.has(w));
  const out = new Set(words);
  for (let i = 1; i < words.length; i++) out.add(`${words[i - 1]} ${words[i]}`);
  return [...out];
}

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

function words({ dataDir, symbols, benchmark = 'SPY', minDf = 6, maxVocab = 4000 }) {
  const t0 = Date.now();
  const bench = load(dataDir, benchmark).rec;
  const benchByDay = new Map();
  if (bench) bench.bars.forEach((b) => benchByDay.set(Math.floor(b[0] / DAY), b[4]));
  const docs = [];
  for (const { sym, kind, names } of symbols) {
    const { rec, events } = load(dataDir, sym);
    if (!rec || !rec.bars || rec.bars.length < 30 || !events.length) continue;
    const off = (rec.meta && rec.meta.gmtoffset) || 0;
    const closes = rec.bars.map((b) => F.closeTime(b[0], kind, off));
    const nameSet = new Set(names.flatMap((nm) => nm.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').split(/[^\p{L}]+/u)).filter(Boolean));
    for (const e of events) {
      const b = baseIndex(closes, e.at);
      if (b < 0 || b + 1 >= rec.bars.length) continue;
      let r = Math.log(rec.bars[b + 1][4] / rec.bars[b][4]);
      if ((kind === 'stock' || kind === 'etf') && sym !== benchmark && bench) {
        const b0 = benchByDay.get(Math.floor(rec.bars[b][0] / DAY));
        const b1 = benchByDay.get(Math.floor(rec.bars[b + 1][0] / DAY));
        if (b0 && b1) r -= Math.log(b1 / b0);
      }
      const tk = tokens(e.title, nameSet);
      if (tk.length) docs.push({ at: e.at, tk, y: r > 0 ? 1 : 0 });
    }
  }
  if (docs.length < 400) return { n: docs.length, skipped: 'not enough headlines with prices yet' };
  docs.sort((a, b) => a.at - b.at);
  const split = Math.floor(docs.length * 0.8);
  const trainDocs = docs.slice(0, split);
  const testDocs = docs.slice(split);
  const df = new Map();
  for (const d of trainDocs) for (const w of d.tk) df.set(w, (df.get(w) || 0) + 1);
  const vocab = [...df].filter(([, c]) => c >= minDf).sort((a, b) => b[1] - a[1]).slice(0, maxVocab);
  const index = new Map(vocab.map(([w], i) => [w, i]));
  const V = vocab.length;
  const enc = (d) => d.tk.map((w) => index.get(w)).filter((i) => i !== undefined);
  const trainX = trainDocs.map(enc);
  const testX = testDocs.map(enc);
  const base = trainDocs.reduce((s, d) => s + d.y, 0) / trainDocs.length;
  const w = new Float64Array(V);
  let bias = Math.log(base / (1 - base));
  const lambda = 2e-3;
  const order = trainDocs.map((_, i) => i);
  const rand = rng(7);
  for (let epoch = 1; epoch <= 10; epoch++) {
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    const lr = 0.08 / Math.sqrt(epoch);
    for (const i of order) {
      const xs = trainX[i];
      let z = bias;
      for (const j of xs) z += w[j];
      const g = trainDocs[i].y - 1 / (1 + Math.exp(-z));
      bias += lr * g * 0.1;
      for (const j of xs) w[j] += lr * (g - lambda * w[j]);
    }
  }
  let right = 0, ups = 0, ll = 0, llBase = 0;
  testDocs.forEach((d, i) => {
    let z = bias;
    for (const j of testX[i]) z += w[j];
    const p = Math.min(1 - 1e-6, Math.max(1e-6, 1 / (1 + Math.exp(-z))));
    ups += d.y;
    if ((p >= 0.5 ? 1 : 0) === d.y) right++;
    ll -= d.y ? Math.log(p) : Math.log(1 - p);
    llBase -= d.y ? Math.log(base) : Math.log(1 - base);
  });
  const nt = testDocs.length;
  const acc = right / nt;
  const naive = base >= 0.5 ? ups / nt : 1 - ups / nt;
  const ranked = vocab.map(([word, c], i) => ({ word, w: w[i], df: c })).filter((x) => x.df >= minDf * 2);
  ranked.sort((a, b) => b.w - a.w);
  const top = (list) => list.slice(0, 14).map((x) => [x.word, Math.round(x.w * 1000) / 1000, x.df]);
  const weights = {};
  for (const x of vocab.map(([word], i) => ({ word, w: w[i] })).filter((x) => Math.abs(x.w) > 0.02).sort((a, b) => Math.abs(b.w) - Math.abs(a.w)).slice(0, 3000)) weights[x.word] = Math.round(x.w * 1000) / 1000;
  return {
    n: docs.length,
    train: trainDocs.length,
    test: nt,
    since: docs[0].at,
    testFrom: testDocs[0].at,
    vocab: V,
    acc,
    naive,
    logloss: ll / nt,
    loglossBase: llBase / nt,
    useful: acc > naive + 0.01 && ll < llBase,
    bias,
    top: { up: top(ranked), down: top([...ranked].reverse()) },
    weights,
    ms: Date.now() - t0,
  };
}

parentPort.on('message', (task) => {
  try {
    const out = task.type === 'group' ? group(task) : task.type === 'words' ? words(task) : null;
    parentPort.postMessage({ id: task.id, ok: true, out });
  } catch (e) {
    parentPort.postMessage({ id: task.id, ok: false, error: e.stack || e.message });
  }
});
