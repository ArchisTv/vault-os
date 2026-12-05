'use strict';
// The outlook: for every share, fund, currency, crypto coin and commodity, which
// way it leans over the next session and the next five, how sure, and why —
// drawn from what Vault OS has saved:
//   - trend: the price against its 50-day average, and the 20-day against the 50-day;
//   - momentum: the last five sessions' move, against how much it usually moves;
//   - news: the tone of the headlines saved for it in the last seven days
//     (Claude's rating where there is one, the keyword guess otherwise), newer
//     ones counting more;
//   - learner: the learner's chance it is higher in five sessions (learn.js);
//   - community: the share of StockTwits posts tagged bullish.
// Each part is a number from −1 (down) to +1 (up). They are added with weights
// into a chance it is higher. Direction: up at 54% or more, down at 46% or less,
// otherwise unclear. Confidence: from how far the chance is from even, lowered
// when the record shows that level has not been right more often than not.
//
// Every day's outlooks are logged (once a day, after 07:00) and scored when the
// sessions have closed, so the hit rate is measured, not claimed. A backtest
// over the last year (trend, momentum and news only: the learner and the
// community cannot be replayed honestly) gives a first measure. Each day the
// weights are fitted again to the backtest and the record; the fitted weights
// replace the starting ones only when they do better on the newest 30% they
// were not fitted on. Patterns from the past — not advice, not a forecast to
// trade on.

const fs = require('fs');
const path = require('path');
const { readJson, writeJson } = require('./fetchutil');

const HORIZONS = [1, 5];
const PARTS = ['trend', 'momentum', 'news', 'learner', 'community'];
// Starting weights: an assumption (equal-ish, the learner a little more for five
// sessions), replaced by fitted weights once they prove better on unseen days.
const PRIOR = { 1: [0.2, 0.1, 0.25, 0.2, 0.1], 5: [0.25, 0.1, 0.2, 0.4, 0.1] };
const UP = 0.54;
const DOWN = 0.46;
const CONF = ['low', 'medium', 'high'];
const DAY = 864e5;
const KEEP_MONTHS = 12;
const LOAD_MONTHS = 6;
// The method's version, kept with each logged row (index 16), so a change of method can be told apart in the record.
const METHOD = 2;
const sig = (z) => 1 / (1 + Math.exp(-z));
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
const pctS = (x, d = 1) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(d)}%`;
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const SCORE = { positive: 1, negative: -1, neutral: 0 };

// ---- the parts, from daily bars [t,o,h,l,c,v] up to index i, and the price now --------------

function priceParts(closes, i, c) {
  if (i < 59) return null;
  let s1 = 0;
  let s2 = 0;
  for (let k = i - 19; k <= i; k++) { const r = Math.log(closes[k] / closes[k - 1]); s1 += r; s2 += r * r; }
  const sd = Math.sqrt(Math.max(1e-10, s2 / 20 - (s1 / 20) ** 2));
  let m20 = 0;
  let m50 = 0;
  for (let k = i - 49; k <= i; k++) { const v = k === i ? c : closes[k]; m50 += v; if (k > i - 20) m20 += v; }
  m20 /= 20;
  m50 /= 50;
  const r5 = Math.log(c / closes[i - 5]);
  return {
    sd,
    m20,
    m50,
    r5,
    trend: Math.tanh(Math.log(c / m50) / (sd * Math.sqrt(20)) + (m20 > m50 ? 0.15 : -0.15)),
    momentum: Math.tanh(r5 / (sd * Math.sqrt(5))),
  };
}

// Headlines up to `until` (ms): oldest first, as saved by EventStore.
function newsPart(events, until, lo = 0) {
  let net = 0;
  let mass = 0;
  let n = 0;
  const cnt = { positive: 0, negative: 0, neutral: 0, claude: 0 };
  const from = until - 7 * DAY;
  // events are sorted by time: walk back from the newest at or before `until`.
  let k = upperBound(events, until, lo) - 1;
  let newest = null;
  for (; k >= 0 && events[k].at >= from; k--) {
    const e = events[k];
    const s = SCORE[e.impact] ?? 0;
    const w = (e.method === 'claude' ? 1 : 0.6) * Math.exp(-(until - e.at) / (3 * DAY));
    net += w * s;
    mass += w;
    n++;
    cnt[e.impact in cnt ? e.impact : 'neutral']++;
    if (e.method === 'claude') cnt.claude++;
    if (!newest) newest = e;
  }
  return { v: n ? net / (mass + 1.5) : 0, n, cnt, newest };
}

function upperBound(events, t, lo = 0) {
  let a = lo;
  let b = events.length;
  while (a < b) { const m = (a + b) >> 1; if (events[m].at <= t) a = m + 1; else b = m; }
  return a;
}

// ---- weights --------------------------------------------------------------------------------

function predictZ(w, b, f) {
  let z = b;
  for (let j = 0; j < f.length; j++) if (f[j] !== null && Number.isFinite(f[j])) z += w[j] * f[j];
  return z;
}

// Logistic regression by Newton steps, pulled towards the prior (L2), on rows { f, y }.
function fit(rows, prior, lambda = 8) {
  const d = prior.length + 1;
  let w = [0, ...prior];
  const p0 = [0, ...prior];
  for (let it = 0; it < 12; it++) {
    const g = new Array(d).fill(0);
    const H = Array.from({ length: d }, () => new Array(d).fill(0));
    for (const r of rows) {
      const x = [1, ...r.f.map((v) => (v === null || !Number.isFinite(v) ? 0 : v))];
      let z = 0;
      for (let j = 0; j < d; j++) z += w[j] * x[j];
      const p = sig(z);
      const e = p - r.y;
      const q = p * (1 - p);
      for (let j = 0; j < d; j++) {
        g[j] += e * x[j];
        if (!x[j]) continue;
        for (let k = j; k < d; k++) H[j][k] += q * x[j] * x[k];
      }
    }
    for (let j = 0; j < d; j++) {
      for (let k = 0; k < j; k++) H[j][k] = H[k][j];
      g[j] += 2 * lambda * (w[j] - p0[j]);
      H[j][j] += 2 * lambda;
    }
    const step = solve(H, g);
    if (!step) break;
    let moved = 0;
    for (let j = 0; j < d; j++) { w[j] -= step[j]; moved += Math.abs(step[j]); }
    if (moved < 1e-6) break;
  }
  w = w.map((x) => clamp(x, -3, 3));
  return { b: w[0], w: w.slice(1) };
}

function solve(A, bv) {
  const n = bv.length;
  const M = A.map((row, i) => [...row, bv[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

// How a set of weights does on rows: hit rate of its up/down calls, log loss, against always the common way.
function evaluate(rows, w, b) {
  let calls = 0;
  let hits = 0;
  let ll = 0;
  let ups = 0;
  for (const r of rows) {
    const p = clamp(sig(predictZ(w, b, r.f)), 1e-4, 1 - 1e-4);
    ll -= r.y ? Math.log(p) : Math.log(1 - p);
    ups += r.y;
    if (p >= UP || p <= DOWN) { calls++; if ((p >= UP ? 1 : 0) === r.y) hits++; }
  }
  const n = rows.length;
  const base = n ? ups / n : 0.5;
  let llBase = 0;
  for (const r of rows) llBase -= r.y ? Math.log(clamp(base, 1e-4, 1 - 1e-4)) : Math.log(clamp(1 - base, 1e-4, 1 - 1e-4));
  return { n, calls, hits, acc: calls ? hits / calls : null, logloss: n ? ll / n : null, loglossBase: n ? llBase / n : null, upShare: base };
}

const confOf = (p) => { const m = Math.abs(p - 0.5); return m >= 0.12 ? 2 : m >= 0.07 ? 1 : 0; };
const dirOf = (p) => (p >= UP ? 1 : p <= DOWN ? -1 : 0);

// ---- the outlook ----------------------------------------------------------------------------

class Outlook {
  // prices: PriceStore; events: EventStore; intraday: IntradayStore; learner: Learner;
  // sentimentOf(ticker) → { bullish, tagged } or null.
  // videoOf(ticker) → { lean (-1..1), n, channels } from trusted market videos, or null (videos.js).
  constructor({ dataDir, log, prices, events, intraday, learner, sentimentOf, companies, videoOf = () => null }) {
    this.videoOf = videoOf;
    this.dir = path.join(dataDir, 'history', 'outlooks');
    fs.mkdirSync(this.dir, { recursive: true });
    this.modelFile = path.join(dataDir, 'history', 'outlook-model.json');
    this.log = log;
    this.prices = prices;
    this.events = events;
    this.intraday = intraday;
    this.learner = learner;
    this.sentimentOf = sentimentOf;
    this.companies = companies;
    this.model = readJson(this.modelFile, null);
    this.months = new Map(); // 'YYYY-MM' → { rows, dirty }
    this.loadMonths();
    this.current = new Map(); // ticker → outlook
    this.currentAt = null;
    this.statsCache = null;
  }

  // ---- the log ------------------------------------------------------------------------------
  // A row: [day, sym, kind, h, at, price, p, dir, conf, fTrend, fMom, fNews, fLearner, fComm, up|null, priceLater|null, method]

  monthFile(m) { return path.join(this.dir, `${m}.json`); }

  loadMonths() {
    const files = fs.readdirSync(this.dir).filter((f) => /^\d{4}-\d{2}\.json$/.test(f)).sort();
    const now = new Date();
    const oldest = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - KEEP_MONTHS + 1, 1)).toISOString().slice(0, 7);
    for (const f of files) {
      const m = f.slice(0, 7);
      if (m < oldest) { try { fs.unlinkSync(path.join(this.dir, f)); } catch { /* next time */ } continue; }
    }
    for (const f of files.filter((x) => x.slice(0, 7) >= oldest).slice(-LOAD_MONTHS)) {
      const saved = readJson(path.join(this.dir, f), { rows: [] });
      this.months.set(f.slice(0, 7), { rows: Array.isArray(saved.rows) ? saved.rows : [], dirty: false });
    }
  }

  rows() { return [...this.months.values()].flatMap((m) => m.rows); }

  saveMonths() {
    for (const [m, v] of this.months) {
      if (!v.dirty) continue;
      try { writeJson(this.monthFile(m), { rows: v.rows }); v.dirty = false; } catch (e) { this.log(`outlook: could not save ${m}: ${e.message}`); }
    }
    while (this.months.size > LOAD_MONTHS) this.months.delete(this.months.keys().next().value);
  }

  loggedDay(day) {
    const m = this.months.get(day.slice(0, 7));
    return Boolean(m && m.rows.some((r) => r[0] === day));
  }

  // Logs the day's outlooks once. Shares, funds, currencies and commodities do not
  // trade at weekends, so only crypto is logged on Saturday and Sunday.
  logDay(day = localDate()) {
    if (this.loggedDay(day) || !this.current.size) return 0;
    const wd = new Date().getDay();
    const weekend = wd === 0 || wd === 6;
    const key = day.slice(0, 7);
    if (!this.months.has(key)) this.months.set(key, { rows: [], dirty: true });
    const m = this.months.get(key);
    let n = 0;
    for (const o of this.current.values()) {
      if (weekend && o.kind !== 'crypto') continue;
      for (const hz of HORIZONS) {
        const x = o.horizons[hz];
        if (!x) continue;
        m.rows.push([day, o.ticker, o.kind, hz, o.at, o.price, x.p, x.dirCode, x.confCode, ...o.f, null, null, METHOD]);
        n++;
      }
    }
    m.dirty = true;
    this.saveMonths();
    this.statsCache = null;
    this.log(`outlook: logged ${n} outlooks for ${day}`);
    return n;
  }

  // Each logged outlook is judged on the close h sessions after the session it was made in.
  score() {
    let judged = 0;
    for (const m of this.months.values()) {
      for (const r of m.rows) {
        if (r[14] !== null) continue;
        const bars = this.prices.bars(r[1]);
        if (!bars) continue;
        let i = -1;
        for (let k = bars.length - 1; k >= 0; k--) if (bars[k][0] <= r[4]) { i = k; break; }
        const k = i + r[3];
        if (i < 0 || k >= bars.length) continue;
        // The target session must have closed: a later bar exists, or a day and more has passed.
        if (k === bars.length - 1 && Date.now() - bars[k][0] < 30 * 3600e3) continue;
        const later = bars[k][4];
        r[14] = later > r[5] ? 1 : 0;
        r[15] = later;
        m.dirty = true;
        judged++;
      }
    }
    if (judged) { this.saveMonths(); this.statsCache = null; }
    return judged;
  }

  // ---- the backtest and the weights -----------------------------------------------------------

  // Rows { at, f, y: { 1, 5 }, kind } for the last `sessions` sessions of every
  // instrument, from saved prices and headlines only (learner and community left
  // out). Built once for both horizons, yielding to the server every few instruments.
  async backtestRows(sessions = 250) {
    const out = [];
    const H = Math.max(...HORIZONS);
    let k = 0;
    for (const c of this.companies.list) {
      if (++k % 15 === 0) await new Promise((r) => setImmediate(r));
      const bars = this.prices.bars(c.ticker);
      if (!bars || bars.length < 120) continue;
      const closes = bars.map((b) => b[4]);
      const ev = this.events.list(c.ticker);
      const n = bars.length;
      for (let i = Math.max(60, n - 1 - H - sessions); i < n - 1 - H; i++) {
        const pp = priceParts(closes, i, closes[i]);
        if (!pp) continue;
        const until = bars[i + 1][0] - 60e3;
        const nw = newsPart(ev, until);
        const y = {};
        for (const hz of HORIZONS) y[hz] = closes[i + hz] > closes[i] ? 1 : 0;
        out.push({ at: bars[i][0], kind: c.kind, f: [pp.trend, pp.momentum, nw.n ? nw.v : null, null, null], y });
      }
    }
    return out.sort((a, b) => a.at - b.at);
  }

  liveRows(hz) {
    return this.rows().filter((r) => r[3] === hz && r[14] !== null).map((r) => ({ at: r[4], kind: r[2], f: r.slice(9, 14), y: r[14] })).sort((a, b) => a.at - b.at);
  }

  // Fits the weights again (daily). Keeps the fitted ones only when they beat the
  // current weights on the newest 30% of rows they were not fitted on.
  // Runs in short steps (the server keeps answering between them).
  async refit() {
    const t0 = Date.now();
    const out = { at: Date.now(), day: localDate(), horizons: {} };
    const breathe = () => new Promise((r) => setImmediate(r));
    const rowsAll = await this.backtestRows();
    for (const hz of HORIZONS) {
      await breathe();
      const bt = rowsAll.map((r) => ({ at: r.at, kind: r.kind, f: r.f, y: r.y[hz] }));
      const live = this.liveRows(hz);
      const all = [...bt, ...live].sort((a, b) => a.at - b.at);
      const prior = PRIOR[hz];
      const cur = (this.model && this.model.horizons && this.model.horizons[hz]) || { w: prior, b: 0, source: 'starting weights' };
      const cut = Math.floor(all.length * 0.7);
      const train = all.slice(0, cut);
      const test = all.slice(cut);
      const entry = { w: cur.w, b: cur.b, source: cur.source || 'starting weights', backtest: null, test: null, n: all.length, live: live.length };
      if (train.length >= 500 && test.length >= 200) {
        const fitted = fit(train, prior);
        await breathe();
        const eNew = evaluate(test, fitted.w, fitted.b);
        const eCur = evaluate(test, cur.w, cur.b);
        const ePrior = evaluate(test, prior, 0);
        entry.test = { n: test.length, from: test[0].at, fitted: eNew, current: eCur, prior: ePrior };
        if (eNew.logloss < Math.min(eCur.logloss, ePrior.logloss) - 1e-5) {
          await breathe();
          const final = fit(all, prior);
          entry.w = final.w.map(r3);
          entry.b = r3(final.b);
          entry.source = `fitted ${localDate()} on ${all.length.toLocaleString('en-GB')} days (${live.length} from the record)`;
        } else if (ePrior.logloss < eCur.logloss - 1e-5) {
          entry.w = prior;
          entry.b = 0;
          entry.source = 'starting weights (did better than the fitted ones on unseen days)';
        }
      }
      // The backtest with the weights in use: what the method would have called over the last year.
      await breathe();
      const btSplit = { all: evaluate(bt, entry.w, entry.b), byKind: {}, byConf: [0, 1, 2].map(() => ({ calls: 0, hits: 0 })) };
      for (const kind of ['stock', 'etf', 'forex', 'crypto', 'commodity']) {
        const rs = bt.filter((r) => r.kind === kind);
        if (rs.length) btSplit.byKind[kind] = evaluate(rs, entry.w, entry.b);
      }
      for (const r of bt) {
        const p = sig(predictZ(entry.w, entry.b, r.f));
        const d = dirOf(p);
        if (!d) continue;
        const c = btSplit.byConf[confOf(p)];
        c.calls++;
        if ((d > 0 ? 1 : 0) === r.y) c.hits++;
      }
      entry.backtest = { n: bt.length, from: bt.length ? bt[0].at : null, ...btSplit.all, byKind: btSplit.byKind, byConf: btSplit.byConf.map((c) => ({ ...c, acc: c.calls ? c.hits / c.calls : null })) };
      out.horizons[hz] = entry;
    }
    out.ms = Date.now() - t0;
    this.model = out;
    try { writeJson(this.modelFile, out); } catch (e) { this.log(`outlook: could not save the weights: ${e.message}`); }
    this.statsCache = null;
    this.log(`outlook: weights fitted in ${out.ms} ms — ${HORIZONS.map((hz) => `${hz} session${hz === 1 ? '' : 's'}: ${out.horizons[hz].source}`).join('; ')}`);
    return out;
  }

  weights(hz) {
    const m = this.model && this.model.horizons && this.model.horizons[hz];
    return m ? { w: m.w, b: m.b, source: m.source } : { w: PRIOR[hz], b: 0, source: 'starting weights' };
  }

  // ---- one instrument now ------------------------------------------------------------------------

  compute(sym, kind, name) {
    const bars = this.prices.bars(sym);
    if (!bars || bars.length < 61) return null;
    const closes = bars.map((b) => b[4]);
    const i = closes.length - 1;
    const rec = this.prices.rec(sym);
    const meta = (rec && rec.meta) || {};
    const live = this.intraday ? this.intraday.latest.get(sym) : null;
    // The newest price: a saved sample newer than the last daily bar, else the bar's close.
    const price = live && live[0] >= bars[i][0] ? live[1] : closes[i];
    const asOf = live && live[0] >= bars[i][0] ? live[0] : (meta.asOf || bars[i][0]);
    const pp = priceParts(closes, i, price);
    if (!pp) return null;
    // The last 7 days count, so the recent headlines are enough (history.js keeps two weeks).
    const nw = newsPart(this.events.recent(sym), Date.now());
    let lp = null;
    try { lp = this.learner.predict(sym, kind); } catch { /* none */ }
    const st = this.sentimentOf(sym);
    const comm = st && st.tagged >= 10 ? (st.bullish / st.tagged - 0.5) * 2 : null;
    // The learner counts as far as its own test on unseen years showed an edge: a quarter with none, fully at +3 points.
    const edge = lp && lp.tested ? lp.tested.acc - lp.tested.naive : 0;
    const trust = 0.25 + 0.75 * clamp(edge / 0.03, 0, 1);
    const f = [pp.trend, pp.momentum, nw.n ? nw.v : null, lp ? clamp((lp.p - 0.5) * 5, -1, 1) * trust : null, comm];
    const above50 = (price / pp.m50 - 1) * 100;
    const texts = {
      trend: `${pctS(above50)} against its 50-day average; the 20-day average is ${pp.m20 >= pp.m50 ? 'above' : 'below'} the 50-day`,
      momentum: `${pctS(pp.r5 * 100)} over five sessions, where a typical five-session move is ±${(pp.sd * Math.sqrt(5) * 100).toFixed(1)}%`,
      news: nw.n ? `${nw.n} saved headline${nw.n === 1 ? '' : 's'} in 7 days: ${nw.cnt.positive} good, ${nw.cnt.negative} bad, ${nw.cnt.neutral} neutral${nw.cnt.claude < nw.n ? ` (${nw.n - nw.cnt.claude} by keyword guess)` : ' (rated by Claude)'}` : 'No saved headline in 7 days',
      learner: lp ? `The learner: ${Math.round(lp.p * 100)}% chance higher in 5 sessions${lp.tested ? (edge > 0.005 ? ` (tested edge ${(edge * 100).toFixed(1)} points, so it counts ${Math.round(trust * 100)}%)` : ' (no tested edge, so it counts a quarter)') : ''}` : 'No learner prediction (needs a year of prices)',
      community: comm !== null ? `${Math.round((st.bullish / st.tagged) * 100)}% of ${st.tagged} tagged StockTwits posts bullish` : 'Too few tagged StockTwits posts',
    };
    // Trusted market videos: a small, labelled nudge of at most 2 points, outside the fitted model.
    let vid = null;
    try { vid = this.videoOf(sym); } catch { vid = null; }
    const nudge = vid && vid.n ? clamp(vid.lean, -1, 1) * 0.02 : 0;
    const horizons = {};
    for (const hz of HORIZONS) {
      const wt = this.weights(hz);
      const p = clamp(sig(predictZ(wt.w, wt.b, f)) + nudge, 0.02, 0.98);
      let confCode = confOf(p);
      const known = f.filter((v) => v !== null).length;
      let why = '';
      if (known < 3 && confCode > 0) { confCode = Math.min(confCode, 1); why = 'few signals known'; }
      // A level must be earned: lowered while its record (logged, else backtest) is not right more than half the time,
      // and "high" needs a record at all.
      for (;;) {
        if (!confCode) break;
        const cal = this.calibration(hz, confCode);
        if (cal && cal.acc !== null && cal.acc <= 0.5) { why = `its record at that level is ${Math.round(cal.acc * 100)}% right`; confCode--; continue; }
        if (!cal && confCode === 2) { why = 'no record yet at the high level'; confCode--; continue; }
        break;
      }
      const dirCode = dirOf(p);
      const contrib = PARTS.map((id, j) => ({ id, v: f[j], push: f[j] === null ? 0 : wt.w[j] * f[j] }));
      horizons[hz] = {
        p: r3(p),
        dir: dirCode > 0 ? 'up' : dirCode < 0 ? 'down' : 'unclear',
        dirCode,
        conf: CONF[confCode],
        confCode,
        confWhy: why || null,
        reasons: contrib.filter((x) => x.v !== null && Math.abs(x.push) >= 0.01).sort((a, b) => Math.abs(b.push) - Math.abs(a.push)).slice(0, 3)
          .map((x) => ({ id: x.id, text: texts[x.id], push: x.push >= 0 ? 'up' : 'down' }))
          .concat(nudge ? [{ id: 'videos', text: `${vid.n} trusted video${vid.n === 1 ? '' : 's'} in 14 days (${vid.channels.slice(0, 2).join(', ')}) lean ${nudge > 0 ? 'up' : 'down'}: a small labelled nudge of ${Math.abs(nudge * 100).toFixed(1)} points, not part of the fitted model`, push: nudge > 0 ? 'up' : 'down' }] : []),
        weights: wt.source,
      };
    }
    const value = {
      ticker: sym,
      name: name || sym,
      kind,
      at: Date.now(),
      price,
      asOf,
      currency: meta.currency || '',
      change1d: i >= 1 ? r3((price / closes[i - 1] - 1) * 100) : null,
      f: f.map(r3),
      parts: Object.fromEntries(PARTS.map((id, j) => [id, { v: r3(f[j]), text: texts[id] }])),
      newest: nw.newest ? { title: nw.newest.title, at: nw.newest.at, source: nw.newest.source, impact: nw.newest.impact } : null,
      horizons,
    };
    return value;
  }

  // All instruments, from saved data only (no requests). list: [{ ticker, kind, name }].
  // Yields to the server whenever 15 ms of work have passed, so it never stalls.
  async computeAll(list) {
    const t0 = Date.now();
    const next = new Map();
    let slice = Date.now();
    for (const u of list) {
      if (Date.now() - slice > 15) { await new Promise((r) => setImmediate(r)); slice = Date.now(); }
      try { const o = this.compute(u.ticker, u.kind, u.name); if (o) next.set(u.ticker, o); } catch (e) { this.log(`outlook: ${u.ticker}: ${e.message}`); }
    }
    this.current = next;
    this.currentAt = Date.now();
    return Date.now() - t0;
  }

  // ---- the record ------------------------------------------------------------------------------

  calibration(hz, confCode) {
    const st = this.stats();
    const live = st.live[hz] && st.live[hz].byConf[confCode];
    if (live && live.calls >= 40) return live;
    const bt = this.model && this.model.horizons && this.model.horizons[hz] && this.model.horizons[hz].backtest;
    const b = bt && bt.byConf && bt.byConf[confCode];
    return b && b.calls >= 100 ? b : null;
  }

  stats() {
    if (this.statsCache) return this.statsCache;
    const live = {};
    const days = new Map();
    for (const hz of HORIZONS) live[hz] = { made: 0, judged: 0, calls: 0, hits: 0, unclear: 0, brier: 0, byConf: [0, 1, 2].map(() => ({ calls: 0, hits: 0 })), byKind: {} };
    for (const r of this.rows()) {
      const L = live[r[3]];
      if (!L) continue;
      L.made++;
      if (r[14] === null) continue;
      L.judged++;
      L.brier += (r[6] - r[14]) ** 2;
      if (!r[7]) { L.unclear++; continue; }
      const hit = (r[7] > 0 ? 1 : 0) === r[14];
      L.calls++;
      if (hit) L.hits++;
      const c = L.byConf[r[8]] || L.byConf[0];
      c.calls++;
      if (hit) c.hits++;
      const k = L.byKind[r[2]] || (L.byKind[r[2]] = { calls: 0, hits: 0 });
      k.calls++;
      if (hit) k.hits++;
      const dkey = `${r[0]}|${r[3]}`;
      const d = days.get(dkey) || { day: r[0], h: r[3], calls: 0, hits: 0 };
      d.calls++;
      if (hit) d.hits++;
      days.set(dkey, d);
    }
    const acc = (x) => ({ ...x, acc: x.calls ? x.hits / x.calls : null });
    for (const hz of HORIZONS) {
      const L = live[hz];
      L.acc = L.calls ? L.hits / L.calls : null;
      L.brier = L.judged ? L.brier / L.judged : null;
      L.byConf = L.byConf.map(acc);
      L.byKind = Object.fromEntries(Object.entries(L.byKind).map(([k, v]) => [k, acc(v)]));
    }
    const all = this.rows();
    this.statsCache = {
      live,
      days: [...days.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, 28).map(acc),
      since: all.length ? all.reduce((m, r) => (r[0] < m ? r[0] : m), all[0][0]) : null,
      rows: all.length,
    };
    return this.statsCache;
  }

  // ---- views -------------------------------------------------------------------------------------

  one(sym) { return this.current.get(sym) || null; }

  // The strongest calls each way (five sessions), and the record.
  view() {
    const list = [...this.current.values()];
    const strength = (o) => Math.abs(o.horizons[5].p - 0.5) + (o.horizons[5].confCode * 0.01);
    const ups = list.filter((o) => o.horizons[5].dir === 'up').sort((a, b) => strength(b) - strength(a)).slice(0, 8);
    const downs = list.filter((o) => o.horizons[5].dir === 'down').sort((a, b) => strength(b) - strength(a)).slice(0, 8);
    const slim = (o) => ({ ticker: o.ticker, name: o.name, kind: o.kind, price: o.price, currency: o.currency, change1d: o.change1d, h1: pick(o.horizons[1]), h5: pick(o.horizons[5]) });
    const counts = { up: 0, down: 0, unclear: 0 };
    for (const o of list) counts[o.horizons[5].dir]++;
    const m = this.model;
    return {
      at: this.currentAt,
      instruments: list.length,
      counts,
      up: ups.map(slim),
      down: downs.map(slim),
      record: this.stats(),
      weights: Object.fromEntries(HORIZONS.map((hz) => {
        const e = m && m.horizons && m.horizons[hz];
        const wt = this.weights(hz);
        return [hz, { parts: PARTS.map((id, j) => ({ id, w: wt.w[j] })), source: wt.source, backtest: e ? e.backtest : null, test: e ? e.test : null }];
      })),
      fittedAt: m ? m.at : null,
      thresholds: { up: UP, down: DOWN },
      loggedToday: this.loggedDay(localDate()),
    };
  }
}

function pick(x) { return x ? { p: x.p, dir: x.dir, conf: x.conf, confWhy: x.confWhy, reasons: x.reasons } : null; }

module.exports = { Outlook, HORIZONS, PARTS };
