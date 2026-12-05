'use strict';
// The learner. Once a day (and whenever the owner presses Run) it reads the
// saved price history and headlines of every instrument and, in worker threads
// so the server stays quick to answer, learns:
//   - which signals — trend, momentum, money flow, unusual volume, the 52-week
//     range, how jumpy it is, the tone and amount of its headlines — came before
//     a rise over the next five sessions, separately for shares, funds,
//     currencies, crypto and commodities, tested on each of the last three years
//     with a model that never saw them;
//   - what good, bad and neutral headlines did to each instrument's price;
//   - which words in headlines came before rises and falls.
// From that it gives each instrument a prediction: the chance it is higher in
// five sessions and the range it will likely be in. Every day's predictions
// are kept and scored afterwards, so the record shows whether they are worth
// anything. Patterns from the past, never advice.
//
// It uses at most the owner's share of the processor threads (Settings), waits
// while the computer is busy or short of memory, and stops its threads when done.

const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const { readJson, writeJson } = require('./fetchutil');
const F = require('./features');
const { TAIL_DAYS } = require('./history');

const KINDS = ['stock', 'etf', 'forex', 'crypto', 'commodity'];
const DAY = 864e5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

class Learner {
  constructor({ dataDir, log, prices, events, companies, budget, pcLoad }) {
    this.dataDir = dataDir;
    this.dir = path.join(dataDir, 'history');
    this.file = path.join(this.dir, 'model.json');
    this.recordFile = path.join(this.dir, 'predictions.json');
    this.log = log;
    this.prices = prices;
    this.events = events;
    this.companies = companies;
    this.budget = budget; // () → percent of processor threads
    this.pcLoad = pcLoad; // () → { cpu: 0..100, freeMB }
    this.model = readJson(this.file, null);
    this.record = readJson(this.recordFile, { days: {} });
    this.running = false;
    this.progress = null;
    this.live = new Map(); // symbol → { key, value }
    this.lastRun = null; // { at, ms, workers, peakCpu }
  }

  workerCount() {
    const cores = os.cpus().length;
    return Math.max(1, Math.min(cores - 1, Math.round((cores * this.budget()) / 100)));
  }

  // ---- learning --------------------------------------------------------------------------

  async run({ line = () => {}, manual = false } = {}) {
    if (this.running) throw new Error('The learner is already running.');
    this.running = true;
    const started = Date.now();
    try {
      // Wait while the computer is busy or short of memory, unless started by hand.
      for (let tries = 0; !manual && tries < 12; tries++) {
        const load = this.pcLoad();
        if (load.cpu < 75 && load.freeMB > 1500 && !load.over) break;
        this.progress = { stage: load.over ? 'waiting: Vault OS is over its share of the computer' : `waiting: the computer is busy (${Math.round(load.cpu)}% processor, ${Math.round(load.freeMB)} MB free)` };
        line(this.progress.stage);
        await sleep(5 * 60e3);
      }
      // 1. Every instrument's price history, fetched or topped up (paced).
      const list = this.companies.list;
      let got = 0;
      for (const [i, c] of list.entries()) {
        this.progress = { stage: 'prices', done: i, total: list.length };
        const had = this.prices.bars(c.ticker);
        try { await this.prices.daily(c.ticker, 6 * 60); got++; } catch { /* keep going */ }
        if (!had) await sleep(350);
        if (i % 40 === 39) line(`price history: ${i + 1} of ${list.length}`);
      }
      this.events.flush();
      // 2. Learn, in worker threads.
      const workers = this.workerCount();
      const tasks = KINDS.map((kind) => ({ type: 'group', kind, dataDir: this.dataDir, symbols: list.filter((c) => c.kind === kind).map((c) => c.ticker) }));
      tasks.push({ type: 'words', dataDir: this.dataDir, symbols: list.map((c) => ({ sym: c.ticker, kind: c.kind, names: c.names || [c.name] })) });
      this.progress = { stage: 'learning', done: 0, total: tasks.length, workers };
      line(`learning with ${workers} thread${workers === 1 ? '' : 's'}`);
      const results = await this.pool(tasks, workers, (done) => { this.progress = { stage: 'learning', done, total: tasks.length, workers }; });
      // 3. Keep what was learned.
      const kinds = {};
      const symbols = {};
      for (const r of results.slice(0, KINDS.length)) {
        if (!r || !r.kind) continue;
        const { per, ...rest } = r;
        kinds[r.kind] = rest;
        for (const [sym, v] of Object.entries(per || {})) symbols[sym] = { ...v, kind: r.kind };
      }
      const words = results[KINDS.length] || null;
      this.model = { at: Date.now(), day: localDate(), version: 1, features: F.FEATURES.map((f) => f.id), horizon: F.HORIZON, kinds, words, symbols, prices: got, workers, events: this.events.stats().events, ms: Date.now() - started };
      writeJson(this.file, this.model);
      this.live.clear();
      this.scoreRecord();
      this.lastRun = { at: Date.now(), ms: Date.now() - started, workers };
      const summary = KINDS.filter((k) => kinds[k] && kinds[k].folds && kinds[k].folds.length).map((k) => {
        const f = kinds[k].folds[kinds[k].folds.length - 1];
        return `${k} ${(f.acc * 100).toFixed(1)}% vs ${(f.naive * 100).toFixed(1)}%`;
      }).join(', ');
      this.log(`learner: done in ${Math.round((Date.now() - started) / 1000)} s with ${workers} threads; last-year accuracy ${summary}; words ${words && words.acc ? `${(words.acc * 100).toFixed(1)}% vs ${(words.naive * 100).toFixed(1)}% on ${words.test}` : (words && words.skipped) || '—'}`);
      return `Learned from ${Object.values(kinds).reduce((s, k) => s + (k.n || 0), 0).toLocaleString('en-GB')} trading days of ${Object.keys(symbols).length} instruments and ${words && words.n ? words.n.toLocaleString('en-GB') : 0} headlines.`;
    } finally {
      this.running = false;
      this.progress = null;
    }
  }

  // Runs tasks on up to n worker threads; results in task order.
  pool(tasks, n, onDone) {
    return new Promise((resolve) => {
      const results = new Array(tasks.length).fill(null);
      let next = 0;
      let done = 0;
      const workers = [];
      const finish = () => { for (const w of workers) w.terminate(); resolve(results); };
      const feed = (w) => {
        if (next >= tasks.length) { if (done >= tasks.length) finish(); return; }
        const id = next++;
        w.busy = id;
        w.postMessage({ ...tasks[id], id });
      };
      for (let i = 0; i < Math.min(n, tasks.length); i++) {
        const w = new Worker(path.join(__dirname, 'learn-worker.js'));
        w.on('message', (msg) => {
          if (msg.ok) results[msg.id] = msg.out; else this.log(`learner: task ${tasks[msg.id].type} ${tasks[msg.id].kind || ''} failed: ${String(msg.error).split('\n')[0]}`);
          done++;
          onDone(done);
          if (done >= tasks.length) finish(); else feed(w);
        });
        w.on('error', (e) => {
          this.log(`learner: a thread stopped: ${e.message}`);
          done++;
          if (done >= tasks.length) finish(); else feed(w);
        });
        workers.push(w);
        feed(w);
      }
      if (!tasks.length) resolve(results);
    });
  }

  // ---- predictions -------------------------------------------------------------------------

  kindModel(kind) {
    const k = this.model && this.model.kinds && this.model.kinds[kind];
    return k && k.final ? k : null;
  }

  // The prediction for one instrument now: from its latest prices and headlines.
  predict(sym, kind) {
    const km = this.kindModel(kind);
    const bars = this.prices.bars(sym);
    if (!km || !bars || bars.length < F.WARMUP + 5) return null;
    const last = bars[bars.length - 1];
    // Today's row reads the 3 days before the last close: the recent headlines cover
    // that unless the last price is old, then the whole history is read.
    const ev = last[0] >= Date.now() - (TAIL_DAYS - 5) * DAY ? this.events.recent(sym) : this.events.list(sym);
    const key = `${this.model.at}|${last[0]}|${last[4]}|${ev.length}`;
    const hit = this.live.get(sym);
    if (hit && hit.key === key) return hit.value;
    const rec = this.prices.rec(sym);
    const off = (rec && rec.meta && rec.meta.gmtoffset) || 0;
    const f = F.build(bars, ev, { kind, off, from: bars.length - 1 });
    const i = f.n - 1;
    if (!f.ok[i]) return null;
    const { p, contrib } = F.score(km.final, f.X, i);
    const s = (this.model.symbols && this.model.symbols[sym]) || {};
    const band = s.band || null;
    const vol = f.vol[i];
    const c = f.c[i];
    const at = (q) => c * Math.exp(q * vol * Math.sqrt(F.HORIZON));
    const reasons = contrib.map((v, j) => {
      const raw = f.X[i * F.D + j];
      const feat = F.FEATURES[j];
      if ((feat.id === 'news' && f.X[i * F.D + 10] === 0) || ((feat.id === 'flow' || feat.id === 'surge') && raw === 0)) return null;
      const high = feat.id === 'newsN' || feat.id === 'vol' ? (raw - km.final.mean[j]) >= 0 : raw >= 0;
      return { id: feat.id, part: feat.part, text: high ? feat.up : feat.down, push: v >= 0 ? 'up' : 'down', size: Math.abs(v) };
    }).filter((x) => x && x.size >= 0.01).sort((a, b) => b.size - a.size).slice(0, 4)
      .map((x) => ({ ...x, size: Math.round(x.size * 1000) / 1000 }));
    const lastFold = km.folds && km.folds.length ? km.folds[km.folds.length - 1] : null;
    const value = {
      p: Math.round(p * 1000) / 1000,
      horizon: F.HORIZON,
      price: c,
      band: band ? { lo: at(band[0]), mid: at(band[1]), hi: at(band[2]), loPct: (Math.exp(band[0] * vol * Math.sqrt(F.HORIZON)) - 1) * 100, hiPct: (Math.exp(band[2] * vol * Math.sqrt(F.HORIZON)) - 1) * 100 } : null,
      reasons,
      kind,
      tested: lastFold ? { acc: lastFold.acc, naive: lastFold.naive, skill: lastFold.skill, conf: lastFold.conf, confAcc: lastFold.confAcc, n: lastFold.n, from: lastFold.from, to: lastFold.to } : null,
      own: s.record || null,
      learnedAt: this.model.at,
    };
    this.live.set(sym, { key, value });
    return value;
  }

  newsStats(sym) {
    const s = this.model && this.model.symbols && this.model.symbols[sym];
    const k = s && this.model.kinds[s.kind];
    return s && s.news ? { ...s.news, kind: s.kind, kindStats: k ? k.news : null } : null;
  }

  // How the learned headline words read one title: the chance of a rise by the
  // next close, or null when the word model has not proved itself.
  tone(title, names = []) {
    const wm = this.model && this.model.words;
    if (!wm || !wm.weights || !wm.useful) return null;
    const nameSet = new Set(names.flatMap((nm) => nm.toLowerCase().split(/[^\p{L}]+/u)).filter(Boolean));
    const words = String(title).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').split(/[^\p{L}]+/u).filter((w) => w.length >= 3 && !nameSet.has(w));
    const toks = new Set(words);
    for (let i = 1; i < words.length; i++) toks.add(`${words[i - 1]} ${words[i]}`);
    let z = wm.bias;
    let hits = 0;
    for (const t of toks) if (wm.weights[t] !== undefined) { z += wm.weights[t]; hits++; }
    return hits ? Math.round((1 / (1 + Math.exp(-z))) * 100) / 100 : null;
  }

  // ---- the record of predictions -------------------------------------------------------------

  // Saves the day's predictions once (with the day's picks), to be scored later.
  keepDay(day, rows) {
    if (this.record.days[day] || !rows.length) return;
    this.record.days[day] = { at: Date.now(), items: Object.fromEntries(rows.map((r) => [r.ticker, [r.p, r.price, r.kind]])) };
    const keep = Object.keys(this.record.days).sort().slice(-400);
    this.record.days = Object.fromEntries(keep.map((d) => [d, this.record.days[d]]));
    this.scoreRecord();
  }

  // A prediction is judged on the close five sessions after the day it was made.
  scoreRecord() {
    for (const d of Object.values(this.record.days)) {
      for (const [sym, item] of Object.entries(d.items)) {
        if (item.length > 3) continue; // already judged
        const bars = this.prices.bars(sym);
        if (!bars) continue;
        let i = -1;
        for (let k = bars.length - 1; k >= 0; k--) if (bars[k][0] <= d.at) { i = k; break; }
        if (i < 0 || i + F.HORIZON >= bars.length) continue;
        const later = bars[i + F.HORIZON][4];
        item.push(later > item[1] ? 1 : 0, later);
      }
    }
    try { writeJson(this.recordFile, this.record); } catch { /* next time */ }
  }

  recordView() {
    let n = 0, right = 0, conf = 0, confRight = 0, brier = 0;
    const days = [];
    for (const [day, d] of Object.entries(this.record.days).sort((a, b) => (a[0] < b[0] ? 1 : -1))) {
      let dn = 0, dr = 0;
      for (const item of Object.values(d.items)) {
        if (item.length < 5) continue;
        const [p, , , up] = item;
        n++; dn++;
        brier += (p - up) ** 2;
        if ((p >= 0.5 ? 1 : 0) === up) { right++; dr++; }
        if (Math.abs(p - 0.5) >= 0.05) { conf++; if ((p >= 0.5 ? 1 : 0) === up) confRight++; }
      }
      days.push({ day, made: Object.keys(d.items).length, judged: dn, right: dr });
    }
    return { days: days.slice(0, 30), judged: n, right, acc: n ? right / n : null, conf, confAcc: conf ? confRight / conf : null, brier: n ? brier / n : null, since: Object.keys(this.record.days).sort()[0] || null };
  }

  view() {
    const m = this.model;
    return {
      running: this.running,
      progress: this.progress,
      at: m ? m.at : null,
      workers: this.workerCount(),
      lastRun: this.lastRun,
      kinds: m ? Object.fromEntries(Object.entries(m.kinds).map(([k, v]) => [k, {
        n: v.n, symbols: v.symbols, from: v.from, to: v.to, skipped: v.skipped || null,
        folds: (v.folds || []).map(({ buckets, ...f }) => f),
        buckets: v.folds && v.folds.length ? v.folds[v.folds.length - 1].buckets : null,
        weights: v.final ? F.FEATURES.map((f, j) => ({ id: f.id, part: f.part, w: Math.round(v.final.w[j + 1] * 1000) / 1000 })) : null,
        news: v.news || null,
      }])) : {},
      words: m && m.words ? { n: m.words.n, test: m.words.test, acc: m.words.acc, naive: m.words.naive, useful: m.words.useful, top: m.words.top, since: m.words.since, testFrom: m.words.testFrom, skipped: m.words.skipped || null } : null,
      record: this.recordView(),
    };
  }
}

module.exports = { Learner, KINDS };
