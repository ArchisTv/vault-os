'use strict';
// Today's signals: every instrument Vault OS knows, ranked by the learner's
// prediction — the chance it is higher in five sessions (learn.js), nudged a
// little by the StockTwits community — up to five leaning up ("long") and five
// leaning down ("short"), and a record of how earlier days' picks went. Until
// the learner has run, the five signals rank them instead (the first method).
// It ranks patterns from the past; it does not know the future. The record is
// there so the owner can see whether the picks have been worth anything.

const fs = require('fs');
const { writeJson } = require('./fetchutil'); // through a temporary file: a crash never leaves half a file
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const pct = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b ? ((a - b) / b) * 100 : null);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// With a prediction: a chance of at least 55% one way. Without one (the first
// method): three known signals, three of them pointing the same way.
const LONG_P = 0.55;
const SHORT_P = 0.45;
const qualifies = (r) => (r.p !== null && r.p !== undefined ? (r.lean === 'up' ? r.p >= LONG_P : r.lean === 'down' ? r.p <= SHORT_P : false) : r.known >= 3 && r.agree >= 3);
const longs = (ranked) => ranked.filter((r) => r.lean === 'up' && qualifies(r)).sort((a, b) => (b.p ?? b.score) - (a.p ?? a.score)).slice(0, 5);
const shorts = (ranked) => ranked.filter((r) => r.lean === 'down' && qualifies(r)).sort((a, b) => (a.p ?? a.score) - (b.p ?? b.score)).slice(0, 5);

class Picks {
  constructor({ dataDir, charts, log, onFix }) {
    this.file = path.join(dataDir, 'picks.json');
    this.charts = charts;
    this.log = log;
    this.onFix = onFix || (() => {});
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* first run */ }
    this.days = saved.days || {}; // 'YYYY-MM-DD' → { at, long: [...], short: [...], considered }
    this.current = saved.current || null; // the latest ranking
    this.prices = saved.prices || {}; // ticker → { price, at } for scoring past picks
    this.updating = false;
  }

  save() {
    const keep = Object.keys(this.days).sort().slice(-60);
    this.days = Object.fromEntries(keep.map((d) => [d, this.days[d]]));
    try { writeJson(this.file, { days: this.days, current: this.current, prices: this.prices }); } catch (e) { this.log(`could not save picks: ${e.message}`); }
  }

  // universe: [{ ticker, name, kind, events, maxAgeMin }]; sentimentOf(ticker) → StockTwits
  // data or null; predict(ticker, kind) → the learner's prediction or null.
  async update(universe, sentimentOf, predict = () => null) {
    if (this.updating) return;
    this.updating = true;
    try {
      const ranked = [];
      for (const u of universe) {
        // The server answers between instruments: with saved prices nothing here waits
        // for the network, and the whole list would otherwise run in one go.
        await new Promise((r) => setImmediate(r));
        try {
          const before = this.charts.prices.rec(u.ticker);
          const s = await this.charts.signals(u.ticker, { events: u.events, sentiment: sentimentOf(u.ticker), maxAgeMin: u.maxAgeMin || 60 });
          const parts = Object.fromEntries(Object.entries(s.parts).map(([k, p]) => [k, { v: p.v === null ? null : Math.round(p.v * 100) / 100, text: p.text }]));
          let pred = null;
          try { pred = predict(u.ticker, u.kind); } catch (e) { this.log(`picks: no prediction for ${u.ticker}: ${e.message}`); }
          const comm = s.parts.community && s.parts.community.v !== null ? s.parts.community.v : null;
          const p = pred ? Math.round(clamp(pred.p + (comm !== null ? 0.03 * comm : 0), 0.01, 0.99) * 1000) / 1000 : null;
          ranked.push({
            ticker: u.ticker, name: u.name, kind: u.kind,
            mentions: u.events.filter((e) => Date.now() - e.at < 3 * 864e5).length,
            price: s.price, currency: s.currency, change1d: s.change1d,
            score: p !== null ? Math.round(clamp((p - 0.5) * 5, -1, 1) * 1000) / 1000 : Math.round(s.score * 1000) / 1000,
            lean: p !== null ? (p >= LONG_P ? 'up' : p <= SHORT_P ? 'down' : 'mixed') : s.lean,
            agree: s.agree, known: s.known, parts,
            p, pModel: pred ? pred.p : null,
            band: pred && pred.band ? { lo: pred.band.lo, hi: pred.band.hi, loPct: pred.band.loPct, hiPct: pred.band.hiPct } : null,
            reasons: pred ? pred.reasons.slice(0, 2) : [],
            method: p !== null ? 'prediction' : 'signals',
          });
          this.prices[u.ticker] = { price: s.price, at: Date.now() };
          // Pause only after a request to Yahoo, not after reading the saved history.
          const after = this.charts.prices.rec(u.ticker);
          if (!before || !after || after.fetchedAt !== before.fetchedAt) await sleep(250);
        } catch { /* no data for this one now */ }
      }
      // Prices for earlier picks that are no longer in the list.
      const past = new Set(Object.values(this.days).flatMap((d) => [...d.long, ...d.short].map((x) => x.ticker)));
      for (const t of past) {
        if (ranked.some((r) => r.ticker === t)) continue;
        try { const s = await this.charts.signals(t, {}); this.prices[t] = { price: s.price, at: Date.now() }; } catch { /* keep the old price */ }
        await sleep(250);
      }
      ranked.sort((a, b) => (b.p ?? 0.5 + b.score / 10) - (a.p ?? 0.5 + a.score / 10));
      this.current = { at: Date.now(), ranked };
      // The day's picks are fixed by the first ranking after 07:00 local time.
      const day = localDate();
      if (!this.days[day] && new Date().getHours() >= 7) {
        const pick = (r, side) => ({ ticker: r.ticker, name: r.name, kind: r.kind, side, price: r.price, currency: r.currency, score: r.score, agree: r.agree, known: r.known, p: r.p, method: r.method });
        this.days[day] = {
          at: Date.now(),
          long: longs(ranked).map((r) => pick(r, 'long')),
          short: shorts(ranked).map((r) => pick(r, 'short')),
          considered: ranked.length,
          method: ranked.some((r) => r.p !== null) ? 'prediction' : 'signals',
        };
        try { this.onFix(day, ranked.filter((r) => r.p !== null)); } catch (e) { this.log(`picks: could not keep the day's predictions: ${e.message}`); }
      }
      this.save();
    } finally {
      this.updating = false;
    }
  }

  view() {
    const today = localDate();
    const ranked = (this.current && this.current.ranked) || [];
    const record = [];
    for (const [day, d] of Object.entries(this.days).sort((a, b) => (a[0] < b[0] ? 1 : -1))) {
      const rows = [...d.long, ...d.short].map((p) => {
        const now = this.prices[p.ticker];
        const move = now ? pct(now.price, p.price) : null;
        return { ...p, now: now ? now.price : null, move, right: move === null || day === today ? null : (p.side === 'long' ? move > 0 : move < 0) };
      });
      record.push({ day, at: d.at, considered: d.considered, rows });
    }
    const judged = record.flatMap((r) => r.rows).filter((r) => r.right !== null);
    return {
      updating: this.updating,
      updatedAt: this.current && this.current.at,
      today: this.days[today] || null,
      // Before 07:00, or before the first ranking, today's list is the current ranking.
      preview: this.days[today] ? null : { long: longs(ranked), short: shorts(ranked) },
      thresholds: { long: LONG_P, short: SHORT_P },
      ranked,
      record: record.slice(0, 30),
      hits: { judged: judged.length, right: judged.filter((r) => r.right).length },
    };
  }
}

module.exports = { Picks, localDate };
