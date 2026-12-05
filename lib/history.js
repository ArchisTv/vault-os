'use strict';
// Market memory. For every share, fund, currency, crypto coin and commodity in
// companies.json, Vault OS keeps on disk:
//   - its daily prices: ten years at first, then topped up — the price history
//     the charts and the learner read;
//   - every headline that named it, with the time it appeared and its impact:
//     from the news feeds, from its own Google News search (one search every few
//     minutes, all day), and — once — month by month over the last twelve months;
//   - a daily snapshot of the StockTwits community mood, to learn from later.
// Plus an archive of every headline the feeds bring, one file a month.
// No keys; every source is paced; a source that asks us to slow down is left
// alone for an hour.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { readJson, writeJson } = require('./fetchutil');
const { parseFeed } = require('./news');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) VaultOS/1.0 (personal dashboard)';
const MIN = 60e3;
const DAY = 864e5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safe = (sym) => String(sym).replace(/[^A-Za-z0-9.-]/g, (ch) => `_${ch.charCodeAt(0).toString(16)}`);
const unsafe = (name) => String(name).replace(/_([0-9a-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
const round = (x) => (Number.isFinite(x) ? Number(x.toPrecision(7)) : x);
const monthKey = (ms) => new Date(ms).toISOString().slice(0, 7);
const normTitle = (s) => String(s).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// Headlines kept per instrument (newest first); about 1 MB on disk at most each.
const MAX_EVENTS = 5000;

// ---- Yahoo Finance chart data ----------------------------------------------------------

async function yahoo(symbol, range, interval) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.status = res.status; throw e; }
  const j = await res.json();
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  if (!r || !Array.isArray(r.timestamp)) throw new Error('no chart data');
  const q = (r.indicators && r.indicators.quote && r.indicators.quote[0]) || {};
  const points = [];
  r.timestamp.forEach((t, i) => {
    const c = q.close && q.close[i];
    if (!Number.isFinite(c)) return;
    const o = Number.isFinite(q.open && q.open[i]) ? q.open[i] : c;
    const hi = Number.isFinite(q.high && q.high[i]) ? q.high[i] : Math.max(o, c);
    const lo = Number.isFinite(q.low && q.low[i]) ? q.low[i] : Math.min(o, c);
    const v = Number.isFinite(q.volume && q.volume[i]) ? q.volume[i] : 0;
    points.push({ t: t * 1000, o, h: hi, l: lo, c, v });
  });
  const m = r.meta || {};
  return {
    points,
    meta: {
      currency: String(m.currency || '').slice(0, 6),
      exchange: String(m.fullExchangeName || m.exchangeName || '').slice(0, 40),
      type: String(m.instrumentType || '').slice(0, 20),
      tz: String(m.exchangeTimezoneName || '').slice(0, 40),
      gmtoffset: Number.isFinite(m.gmtoffset) ? m.gmtoffset : 0,
      price: Number.isFinite(m.regularMarketPrice) ? m.regularMarketPrice : (points.length ? points[points.length - 1].c : null),
      asOf: Number.isFinite(m.regularMarketTime) ? m.regularMarketTime * 1000 : null,
    },
  };
}

// ---- daily prices ---------------------------------------------------------------------

class PriceStore {
  constructor({ dataDir, log }) {
    this.dir = path.join(dataDir, 'history', 'prices');
    fs.mkdirSync(this.dir, { recursive: true });
    this.log = log;
    this.cache = new Map(); // symbol → { rec, series }
    this.inflight = new Map();
    this.blockedUntil = 0;
    this.statsCache = null;
  }

  file(sym) { return path.join(this.dir, `${safe(sym)}.json`); }

  rec(sym) {
    const hit = this.cache.get(sym);
    if (hit) return hit.rec;
    const rec = readJson(this.file(sym), null);
    if (rec) this.remember(sym, rec);
    return rec;
  }

  remember(sym, rec) {
    this.cache.delete(sym);
    this.cache.set(sym, { rec, series: null });
    if (this.cache.size > 260) this.cache.delete(this.cache.keys().next().value);
  }

  // { points: [{t,o,h,l,c,v}], meta } from what is on disk, or null.
  series(sym) {
    const rec = this.rec(sym);
    if (!rec) return null;
    const hit = this.cache.get(sym);
    if (!hit.series) hit.series = { points: rec.bars.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })), meta: rec.meta, fetchedAt: rec.fetchedAt };
    return hit.series;
  }

  bars(sym) { const rec = this.rec(sym); return rec ? rec.bars : null; }

  // The daily history, fetched or topped up when older than maxAgeMin.
  async daily(sym, maxAgeMin = 30) {
    const rec = this.rec(sym);
    if (rec && Date.now() - rec.fetchedAt < maxAgeMin * MIN) return this.series(sym);
    if (this.blockedUntil > Date.now()) {
      if (rec) return this.series(sym);
      throw new Error('Yahoo Finance asked us to slow down; try again in a few minutes');
    }
    if (this.inflight.has(sym)) return this.inflight.get(sym);
    const p = this.fetch(sym, rec).finally(() => this.inflight.delete(sym));
    this.inflight.set(sym, p);
    return p;
  }

  async fetch(sym, rec) {
    // First time: ten years. Later: enough to cover the gap since the last fetch.
    const gapDays = rec ? (Date.now() - rec.fetchedAt) / DAY : Infinity;
    const range = !rec || !rec.fullAt ? '10y' : gapDays > 80 ? '1y' : gapDays > 20 ? '3mo' : gapDays > 4 ? '1mo' : '5d';
    try {
      const y = await yahoo(sym, range, '1d');
      const off = y.meta.gmtoffset || 0;
      const key = (t) => Math.floor((t + off * 1000) / DAY);
      const map = new Map((rec ? rec.bars : []).map((b) => [key(b[0]), b]));
      for (const p of y.points) map.set(key(p.t), [p.t, round(p.o), round(p.h), round(p.l), round(p.c), p.v]);
      const next = {
        symbol: sym,
        meta: y.meta,
        bars: [...map.values()].sort((a, b) => a[0] - b[0]),
        fetchedAt: Date.now(),
        fullAt: (rec && rec.fullAt) || (range === '10y' ? Date.now() : null),
      };
      writeJson(this.file(sym), next);
      this.remember(sym, next);
      this.statsCache = null;
      return this.series(sym);
    } catch (e) {
      if (e.status === 429) this.blockedUntil = Date.now() + 10 * MIN;
      if (rec) return this.series(sym);
      throw e;
    }
  }

  stats() {
    if (this.statsCache && Date.now() - this.statsCache.at < 10 * MIN) return this.statsCache.v;
    let symbols = 0;
    let bars = 0;
    let oldest = null;
    let bytes = 0;
    for (const f of fs.readdirSync(this.dir).filter((x) => x.endsWith('.json'))) {
      try {
        const st = fs.statSync(path.join(this.dir, f));
        bytes += st.size;
        const rec = this.rec(unsafe(f.slice(0, -5)));
        if (!rec || !rec.bars.length) continue;
        symbols++;
        bars += rec.bars.length;
        if (oldest === null || rec.bars[0][0] < oldest) oldest = rec.bars[0][0];
      } catch { /* skip */ }
    }
    const v = { symbols, bars, oldest, bytes };
    this.statsCache = { at: Date.now(), v };
    return v;
  }
}

// ---- headlines that named an instrument -------------------------------------------------

// Instruments whose headlines are held in memory at once (the most recently used).
// The rest stay on disk and are read when asked for: about 3 ms an instrument.
const EVENTS_IN_MEMORY = 40;
// The summary keeps the feeds' own headlines of the last 31 days (the Markets list counts 30).
const FEED_DAYS = 31;
// The signals, the outlook and the learner's prediction for today read only the
// last week of headlines, so each instrument's last TAIL_DAYS stay in memory for them.
const TAIL_DAYS = 14;

// What the server needs without reading an instrument's file: counts, the oldest
// headline, the origins, and the feeds' recent headlines (time and title).
function summarize(events) {
  const origins = {};
  for (const e of events) origins[e.origin] = (origins[e.origin] || 0) + 1;
  const from = Date.now() - FEED_DAYS * DAY;
  const feed = [];
  for (let i = events.length - 1; i >= 0 && events[i].at >= from; i--) {
    if (events[i].origin === 'feed') feed.push([events[i].at, events[i].title]);
  }
  feed.reverse();
  return { n: events.length, oldest: events.length ? events[0].at : null, origins, feed };
}

class EventStore {
  constructor({ dataDir, log, inMemory = EVENTS_IN_MEMORY }) {
    this.dir = path.join(dataDir, 'history', 'events');
    fs.mkdirSync(this.dir, { recursive: true });
    this.indexFile = path.join(dataDir, 'history', 'events-index.json');
    this.log = log;
    this.inMemory = Math.max(4, inMemory);
    this.mem = new Map(); // symbol → { events (oldest first), byId, byTitle, changed }; least recently used first
    this.dirty = new Set();
    this.tails = new Map(); // symbol → { at, events }: the last TAIL_DAYS, rebuilt daily or when it changes
    this.totals = null;
    this.version = 0; // changes whenever a headline is added or re-rated
    this.index = this.loadIndex(); // symbol → { n, oldest, origins, feed, size, mtimeMs }
    setInterval(() => this.flush(), 60e3).unref();
  }

  file(sym) { return path.join(this.dir, `${safe(sym)}.json`); }

  readFile(sym) {
    const saved = readJson(this.file(sym), { events: [] });
    return (Array.isArray(saved.events) ? saved.events : []).filter((e) => e && Number.isFinite(e.at)).sort((a, b) => a.at - b.at);
  }

  // The summaries on disk, checked against each file's size and time; a file that
  // changed or is new is read once to summarize it.
  loadIndex() {
    const saved = readJson(this.indexFile, null);
    const old = (saved && saved.v === 1 && saved.syms) || {};
    const syms = {};
    let changed = !saved;
    for (const f of fs.readdirSync(this.dir).filter((x) => x.endsWith('.json'))) {
      const sym = unsafe(f.slice(0, -5));
      let st;
      try { st = fs.statSync(path.join(this.dir, f)); } catch { continue; }
      const e = old[sym];
      if (e && e.size === st.size && e.mtimeMs === st.mtimeMs) { syms[sym] = e; continue; }
      syms[sym] = { ...summarize(this.readFile(sym)), size: st.size, mtimeMs: st.mtimeMs };
      changed = true;
    }
    if (Object.keys(old).some((s) => !syms[s])) changed = true;
    this.index = syms;
    if (changed) this.saveIndex();
    return syms;
  }

  saveIndex() { try { writeJson(this.indexFile, { v: 1, syms: this.index }); } catch (e) { this.log(`history: could not save the headline index: ${e.message}`); } }

  load(sym) {
    let s = this.mem.get(sym);
    if (s) { this.mem.delete(sym); this.mem.set(sym, s); return s; }
    s = { events: this.readFile(sym), byId: null, byTitle: null, changed: false };
    this.mem.set(sym, s);
    this.evict();
    return s;
  }

  // Bounded: the least recently used instruments leave memory (saved first if changed).
  evict() {
    while (this.mem.size > this.inMemory) {
      const sym = this.mem.keys().next().value;
      if (this.dirty.has(sym)) this.save(sym);
      this.meta(sym);
      this.mem.delete(sym);
    }
  }

  maps(s) {
    if (!s.byId) {
      s.byId = new Map(s.events.map((e) => [e.id, e]));
      s.byTitle = new Map(s.events.map((e) => [normTitle(e.title), e]));
    }
    return s;
  }

  // ev: { id, at, title, source, link, impact, method, why, origin }. True when new.
  add(sym, ev) {
    if (!ev || !ev.title || !Number.isFinite(ev.at)) return false;
    const s = this.maps(this.load(sym));
    const tkey = normTitle(ev.title);
    const old = s.byId.get(ev.id) || s.byTitle.get(tkey);
    if (old) {
      // A Claude rating replaces a keyword guess.
      if (ev.method === 'claude' && old.method !== 'claude') {
        old.impact = ev.impact; old.method = 'claude'; old.why = String(ev.why || '').slice(0, 240);
        this.tails.delete(sym);
        this.dirty.add(sym);
        this.version++;
      }
      return false;
    }
    const e = {
      id: ev.id,
      at: ev.at,
      title: String(ev.title).slice(0, 300),
      source: String(ev.source || '').slice(0, 80),
      link: /^https?:\/\//i.test(ev.link || '') ? String(ev.link).slice(0, 600) : '',
      impact: ev.impact || 'neutral',
      method: ev.method || 'keywords',
      origin: ev.origin || 'feed',
    };
    if (ev.why) e.why = String(ev.why).slice(0, 240);
    // Kept in time order: most headlines are new, so they go at or near the end.
    let i = s.events.length;
    while (i > 0 && s.events[i - 1].at > e.at) i--;
    s.events.splice(i, 0, e);
    s.byId.set(e.id, e);
    s.byTitle.set(tkey, e);
    // Bounded: the newest MAX_EVENTS per instrument are kept.
    while (s.events.length > MAX_EVENTS) {
      const gone = s.events.shift();
      s.byId.delete(gone.id);
      s.byTitle.delete(normTitle(gone.title));
    }
    s.changed = true;
    this.tails.delete(sym);
    this.dirty.add(sym);
    this.totals = null;
    this.version++;
    return true;
  }

  // Oldest first. The array itself, for speed: callers read it, never change it.
  list(sym) { return this.load(sym).events; }

  // The headlines of at least the last TAIL_DAYS - 1 days (and any dated later), oldest first.
  // Same rule as list(): read it, never change it.
  recent(sym) {
    const now = Date.now();
    let t = this.tails.get(sym);
    if (!t || now - t.at > DAY) {
      const all = this.list(sym);
      const from = now - TAIL_DAYS * DAY;
      let a = 0;
      let b = all.length;
      while (a < b) { const m = (a + b) >> 1; if (all[m].at < from) a = m + 1; else b = m; }
      t = { at: now, events: all.slice(a) };
      this.tails.set(sym, t);
    }
    return t.events;
  }

  // The summary of one instrument (null when it has no saved headline), without reading its file.
  meta(sym) {
    const s = this.mem.get(sym);
    if (s && (s.changed || !this.index[sym])) {
      const was = this.index[sym] || {};
      this.index[sym] = { ...summarize(s.events), size: was.size || 0, mtimeMs: was.mtimeMs || 0 };
      s.changed = false;
    }
    return this.index[sym] || null;
  }

  count(sym) { const m = this.meta(sym); return m ? m.n : 0; }

  // The feeds' own headlines since `from` (ms), oldest first: [[at, title]].
  recentFeed(sym, from) { const m = this.meta(sym); return m ? m.feed.filter((x) => x[0] >= from) : []; }

  save(sym) {
    const s = this.mem.get(sym);
    if (!s) return;
    try {
      writeJson(this.file(sym), { symbol: sym, events: s.events });
      const st = fs.statSync(this.file(sym));
      this.index[sym] = { ...summarize(s.events), size: st.size, mtimeMs: st.mtimeMs };
      s.changed = false;
      this.dirty.delete(sym);
      this.indexDirty = true;
    } catch (e) { this.log(`history: could not save events for ${sym}: ${e.message}`); }
  }

  flush() {
    for (const sym of [...this.dirty]) this.save(sym);
    if (this.indexDirty) { this.indexDirty = false; this.saveIndex(); }
  }

  stats() {
    if (this.totals && Date.now() - this.totals.at < 5 * MIN) return this.totals.v;
    let events = 0;
    let symbols = 0;
    let oldest = null;
    const origins = {};
    for (const sym of new Set([...this.mem.keys(), ...Object.keys(this.index)])) {
      const m = this.meta(sym);
      if (!m || !m.n) continue;
      symbols++;
      events += m.n;
      for (const [k, n] of Object.entries(m.origins)) origins[k] = (origins[k] || 0) + n;
      if (oldest === null || m.oldest < oldest) oldest = m.oldest;
    }
    const v = { events, symbols, oldest, origins };
    this.totals = { at: Date.now(), v };
    return v;
  }

  // What is held in memory now: { symbols, events }.
  held() {
    let events = 0;
    for (const s of this.mem.values()) events += s.events.length;
    let recent = 0;
    for (const t of this.tails.values()) recent += t.events.length;
    return { symbols: this.mem.size, events, recent, recentSymbols: this.tails.size };
  }
}

// ---- every headline, one file a month ----------------------------------------------------

// One line per headline: { id, at, title, source, section, feed, link, impact,
// assets: [tickers it names] }. Deduplicated by id and by the headline's words
// (the same wire story from two feeds is kept once). The current and previous
// month stay plain text; older months are gzipped (about a tenth of the size);
// months older than keepMonths are deleted. index.json keeps the counts, so
// nothing has to be unpacked to count.
class NewsArchive {
  constructor({ dataDir, log, keepMonths = 36 }) {
    this.dir = path.join(dataDir, 'history', 'news');
    fs.mkdirSync(this.dir, { recursive: true });
    this.log = log;
    this.keepMonths = Math.max(3, keepMonths);
    this.indexFile = path.join(this.dir, 'index.json');
    this.index = readJson(this.indexFile, { months: {} });
    this.seen = new Set();
    this.seenTitles = new Set();
    for (const m of this.rawMonths()) {
      for (const line of this.readLines(m)) {
        try { const o = JSON.parse(line); this.seen.add(o.id); this.seenTitles.add(normTitle(o.title)); } catch { /* a torn line */ }
      }
    }
  }

  rawMonths() { return fs.readdirSync(this.dir).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).map((f) => f.slice(0, 7)).sort(); }

  readLines(m) {
    try { return fs.readFileSync(path.join(this.dir, `${m}.jsonl`), 'utf8').split('\n').filter(Boolean); } catch { return []; }
  }

  saveIndex() { try { writeJson(this.indexFile, this.index); } catch { /* next time */ } }

  // assetsOf(item) → tickers it names; impactOf(item) → 'positive' | 'negative' | 'neutral'.
  add(items, assetsOf = () => [], impactOf = () => null) {
    const byMonth = new Map();
    for (const it of items) {
      if (!it || !it.id || !it.title || this.seen.has(it.id)) continue;
      const tkey = normTitle(it.title);
      this.seen.add(it.id);
      if (this.seenTitles.has(tkey)) continue;
      this.seenTitles.add(tkey);
      const at = it.at || Date.now();
      const m = monthKey(at);
      if (!byMonth.has(m)) byMonth.set(m, []);
      const row = { id: it.id, at, title: it.title, source: it.source, section: it.section, feed: it.feed, link: it.link };
      try { const imp = impactOf(it); if (imp) row.impact = imp; } catch { /* left out */ }
      try { const a = assetsOf(it); if (a && a.length) row.assets = a; } catch { /* left out */ }
      byMonth.get(m).push(JSON.stringify(row));
    }
    let added = 0;
    for (const [m, lines] of byMonth) {
      try {
        fs.appendFileSync(path.join(this.dir, `${m}.jsonl`), `${lines.join('\n')}\n`);
        added += lines.length;
        const e = this.index.months[m] || (this.index.months[m] = { lines: this.readLines(m).length - lines.length, gz: false });
        e.lines += lines.length;
      } catch (e) { this.log(`history: could not archive headlines: ${e.message}`); }
    }
    if (added) this.saveIndex();
    if (this.seen.size > 80000) this.seen = new Set([...this.seen].slice(-40000));
    if (this.seenTitles.size > 80000) this.seenTitles = new Set([...this.seenTitles].slice(-40000));
    return added;
  }

  // Once: lines saved before assets were recorded get them now (plain-text months only).
  tagOld(assetsOf) {
    for (const m of this.rawMonths()) {
      const e = this.index.months[m];
      if (e && e.tagged) continue;
      const lines = this.readLines(m);
      let changed = 0;
      const out = lines.map((line) => {
        try {
          const o = JSON.parse(line);
          if (o.assets) return line;
          const a = assetsOf(o);
          if (a && a.length) { o.assets = a; changed++; return JSON.stringify(o); }
          return line;
        } catch { return line; }
      });
      if (changed) fs.writeFileSync(path.join(this.dir, `${m}.jsonl`), `${out.join('\n')}\n`);
      this.index.months[m] = { ...(this.index.months[m] || {}), lines: lines.length, gz: false, tagged: true };
    }
    this.saveIndex();
  }

  // Months before the previous one are gzipped; months past keepMonths are deleted.
  rotate() {
    const now = new Date();
    const keepRaw = new Set([monthKey(now.getTime()), monthKey(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15))]);
    const oldest = monthKey(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - this.keepMonths + 1, 15));
    let packed = 0;
    let removed = 0;
    for (const m of this.rawMonths()) {
      if (keepRaw.has(m)) continue;
      const src = path.join(this.dir, `${m}.jsonl`);
      try {
        const buf = fs.readFileSync(src);
        fs.writeFileSync(`${src}.gz`, zlib.gzipSync(buf, { level: 9 }));
        fs.unlinkSync(src);
        this.index.months[m] = { ...(this.index.months[m] || {}), lines: buf.toString('utf8').split('\n').filter(Boolean).length, gz: true };
        packed++;
      } catch (e) { this.log(`history: could not pack ${m}: ${e.message}`); }
    }
    for (const f of fs.readdirSync(this.dir)) {
      const m = f.slice(0, 7);
      if (/^\d{4}-\d{2}\.jsonl(\.gz)?$/.test(f) && m < oldest) {
        try { fs.unlinkSync(path.join(this.dir, f)); delete this.index.months[m]; removed++; } catch { /* next time */ }
      }
    }
    if (packed || removed) { this.saveIndex(); this.log(`history: news archive — packed ${packed} month(s), removed ${removed}`); }
  }

  stats() {
    const months = Object.keys(this.index.months).sort();
    let headlines = 0;
    for (const m of months) headlines += this.index.months[m].lines || 0;
    let bytes = 0;
    for (const f of fs.readdirSync(this.dir)) { try { bytes += fs.statSync(path.join(this.dir, f)).size; } catch { /* gone */ } }
    return { headlines, since: months[0] || null, months: months.length, packed: months.filter((m) => this.index.months[m].gz).length, keepMonths: this.keepMonths, bytes };
  }
}

// ---- every price sample, not only the last one ----------------------------------------------
// Each time Vault OS reads a price (the quotes for the news, the daily signals)
// the sample is appended: one file a day, a line per sample ["SYM", time, price].
// Days older than keepDays are compacted into one row per instrument and day
// (open, high, low, close, number of samples) in a file a month; months older
// than keepMonths are deleted. The daily closes themselves are the ten-year
// history in prices/ (PriceStore).
class IntradayStore {
  constructor({ dataDir, log, keepDays = 10, keepMonths = 24 }) {
    this.dir = path.join(dataDir, 'history', 'intraday');
    fs.mkdirSync(this.dir, { recursive: true });
    this.log = log;
    this.keepDays = keepDays;
    this.keepMonths = keepMonths;
    this.buf = [];
    this.latest = new Map(); // sym → [t, price]
    this.files = new Map(); // day file → { size, bySym }
    this.lineCounts = new Map(); // day file → { size, n }
    for (const f of this.dayFiles().slice(-2)) {
      for (const [sym, t, p] of this.parse(f)) {
        const l = this.latest.get(sym);
        if (!l || t > l[0]) this.latest.set(sym, [t, p]);
      }
    }
    setInterval(() => this.flush(), 60e3).unref();
  }

  dayFiles() { return fs.readdirSync(this.dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort(); }

  parse(f) {
    const out = [];
    try {
      for (const line of fs.readFileSync(path.join(this.dir, f), 'utf8').split('\n')) {
        if (!line) continue;
        try { const r = JSON.parse(line); if (Array.isArray(r) && r.length >= 3) out.push(r); } catch { /* torn line */ }
      }
    } catch { /* gone */ }
    return out;
  }

  // True when the sample is new (a price at a time not saved before).
  add(sym, t, price) {
    if (!sym || !Number.isFinite(t) || !Number.isFinite(price) || price <= 0) return false;
    const l = this.latest.get(sym);
    if (l && t <= l[0]) return false;
    this.latest.set(sym, [t, round(price)]);
    this.buf.push([sym, t, round(price)]);
    return true;
  }

  flush() {
    if (!this.buf.length) return;
    const byDay = new Map();
    for (const r of this.buf) {
      const d = new Date(r[1]).toISOString().slice(0, 10);
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(JSON.stringify(r));
    }
    this.buf = [];
    for (const [d, lines] of byDay) {
      try { fs.appendFileSync(path.join(this.dir, `${d}.jsonl`), `${lines.join('\n')}\n`); } catch (e) { this.log(`history: could not save price samples: ${e.message}`); }
    }
  }

  // The saved samples of one instrument for the last `days` days: [[t, price]], oldest first.
  recent(sym, days = 7) {
    this.flush();
    const from = new Date(Date.now() - days * DAY).toISOString().slice(0, 10);
    const out = [];
    for (const f of this.dayFiles().filter((x) => x.slice(0, 10) >= from)) {
      let size = 0;
      try { size = fs.statSync(path.join(this.dir, f)).size; } catch { continue; }
      let hit = this.files.get(f);
      if (!hit || hit.size !== size) {
        const bySym = new Map();
        for (const [s2, t, p] of this.parse(f)) { if (!bySym.has(s2)) bySym.set(s2, []); bySym.get(s2).push([t, p]); }
        hit = { size, bySym };
        this.files.set(f, hit);
        if (this.files.size > 12) this.files.delete(this.files.keys().next().value);
      }
      out.push(...(hit.bySym.get(sym) || []));
    }
    return out.sort((a, b) => a[0] - b[0]);
  }

  // Older days → one row per instrument and day, in daily-YYYY-MM.json.
  compact() {
    this.flush();
    const cutoff = new Date(Date.now() - this.keepDays * DAY).toISOString().slice(0, 10);
    let days = 0;
    for (const f of this.dayFiles()) {
      const d = f.slice(0, 10);
      if (d >= cutoff) continue;
      const bySym = new Map();
      for (const [sym, t, p] of this.parse(f)) { if (!bySym.has(sym)) bySym.set(sym, []); bySym.get(sym).push([t, p]); }
      const mfile = path.join(this.dir, `daily-${d.slice(0, 7)}.json`);
      const month = readJson(mfile, {});
      for (const [sym, rows] of bySym) {
        rows.sort((a, b) => a[0] - b[0]);
        const ps = rows.map((r) => r[1]);
        const list = (month[sym] || []).filter((r) => r[0] !== d);
        list.push([d, ps[0], Math.max(...ps), Math.min(...ps), ps[ps.length - 1], ps.length]);
        month[sym] = list.sort((a, b) => (a[0] < b[0] ? -1 : 1));
      }
      try { writeJson(mfile, month); fs.unlinkSync(path.join(this.dir, f)); this.files.delete(f); days++; } catch (e) { this.log(`history: could not compact ${f}: ${e.message}`); }
    }
    const now = new Date();
    const oldest = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - this.keepMonths + 1, 1)).toISOString().slice(0, 7);
    for (const f of fs.readdirSync(this.dir)) {
      const m = /^daily-(\d{4}-\d{2})\.json$/.exec(f);
      if (m && m[1] < oldest) { try { fs.unlinkSync(path.join(this.dir, f)); } catch { /* next time */ } }
    }
    if (days) this.log(`history: compacted ${days} day(s) of price samples`);
    return days;
  }

  stats() {
    let samples = 0;
    let bytes = 0;
    let rawDays = 0;
    let compactedMonths = 0;
    let first = null;
    for (const f of fs.readdirSync(this.dir).sort()) {
      let size = 0;
      try { size = fs.statSync(path.join(this.dir, f)).size; } catch { continue; }
      bytes += size;
      if (f.endsWith('.jsonl')) {
        rawDays++;
        if (!first) first = f.slice(0, 10);
        const c = this.lineCounts.get(f);
        if (c && c.size === size) samples += c.n;
        else {
          let n = 0;
          try { const b = fs.readFileSync(path.join(this.dir, f)); for (let i = 0; i < b.length; i++) if (b[i] === 10) n++; } catch { /* gone */ }
          this.lineCounts.set(f, { size, n });
          samples += n;
        }
      }
      else if (f.startsWith('daily-')) { compactedMonths++; if (!first || f.slice(6, 13) < first) first = f.slice(6, 13); }
    }
    return { samples, rawDays, compactedMonths, symbols: this.latest.size, bytes, since: first, keepDays: this.keepDays, keepMonths: this.keepMonths, pending: this.buf.length };
  }
}

// ---- the community mood, one snapshot a day ------------------------------------------------

class CommunityLog {
  constructor({ dataDir }) {
    this.file = path.join(dataDir, 'history', 'community.json');
    this.days = readJson(this.file, {});
  }

  // sentiment: { symbol: { data: { bullish, tagged }, at } } from markets.js
  snapshot(day, sentiment) {
    const row = this.days[day] || (this.days[day] = {});
    let n = 0;
    for (const [sym, s] of Object.entries(sentiment || {})) {
      if (!s || !s.data || !(s.data.tagged >= 5)) continue;
      row[sym] = [Math.round((s.data.bullish / s.data.tagged) * 1000) / 1000, s.data.tagged];
      n++;
    }
    const keep = Object.keys(this.days).sort().slice(-400);
    this.days = Object.fromEntries(keep.map((d) => [d, this.days[d]]));
    if (n) { try { writeJson(this.file, this.days); } catch { /* next time */ } }
    return n;
  }

  stats() { const days = Object.keys(this.days).sort(); return { days: days.length, since: days[0] || null }; }
}

// ---- each instrument's own headlines from Google News -----------------------------------------

const KIND_WORD = { stock: 'stock', etf: 'market', forex: 'exchange rate', crypto: 'price', commodity: 'price' };

function gnewsUrl(q) {
  return `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;
}

class Collector {
  // companies: the Companies object from markets.js; guess(item) → { impact, method }.
  constructor({ dataDir, log, companies, events, guess, months = 12 }) {
    this.file = path.join(dataDir, 'history', 'collector.json');
    this.log = log;
    this.companies = companies;
    this.events = events;
    this.guess = guess;
    const saved = readJson(this.file, {});
    this.state = {
      cycle: saved.cycle || {}, // ticker → last search time
      done: saved.done || {}, // "TICKER|YYYY-MM" → headlines found (backfill)
      months: saved.months || months,
      blockedUntil: saved.blockedUntil || 0,
      requests: saved.requests || 0,
      found: saved.found || 0,
      lastAt: saved.lastAt || null,
      lastError: saved.lastError || '',
      completedAt: saved.completedAt || null,
    };
    this.busy = false;
    this.paused = false;
    this.timer = null;
  }

  save() { try { writeJson(this.file, this.state); } catch { /* next time */ } }

  query(c) {
    if (c.query) return c.query;
    const name = (c.names && c.names[0]) || c.name.replace(/\s*\(.*\)$/, '');
    return `"${name}" ${KIND_WORD[c.kind] || ''}`.trim();
  }

  // Backfill tasks still to do, most useful first: the watchlist, then what the news
  // names most, then the rest; for each, the newest month first.
  pending() {
    const list = [...this.companies.list].sort((a, b) => (b.watch - a.watch) || (this.events.count(b.ticker) - this.events.count(a.ticker)));
    const out = [];
    const now = new Date();
    for (let k = 0; k < this.state.months; k++) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 1));
      const m = d.toISOString().slice(0, 7);
      for (const c of list) if (!(`${c.ticker}|${m}` in this.state.done)) out.push({ c, month: m, start: d });
    }
    // Interleave: every instrument's latest month before anyone's older months.
    return out;
  }

  progress() {
    const total = this.companies.list.length * this.state.months;
    const done = Object.keys(this.state.done).length;
    return { total, done: Math.min(done, total), months: this.state.months };
  }

  start() {
    const loop = async () => {
      let wait = 60e3;
      try { wait = await this.step(); } catch (e) { this.log(`collector: ${e.message}`); }
      this.timer = setTimeout(loop, wait);
      this.timer.unref();
    };
    this.timer = setTimeout(loop, 2 * MIN);
    this.timer.unref();
  }

  // One search; returns how long to wait before the next one.
  async step() {
    if (this.paused || this.busy) return 60e3;
    // Vault OS is over its share of the computer: wait (see governor.js).
    if (this.gate && !this.gate()) { this.state.deferred = (this.state.deferred || 0) + 1; return 90e3; }
    if (this.state.blockedUntil > Date.now()) return Math.min(30 * MIN, this.state.blockedUntil - Date.now() + 5e3);
    // 1. The daily round: each instrument's headlines of the last two days, once a day.
    const due = this.companies.list
      .map((c) => ({ c, last: this.state.cycle[c.ticker] || 0 }))
      .filter((x) => Date.now() - x.last > 22 * 3600e3)
      .sort((a, b) => (b.c.watch - a.c.watch) || (a.last - b.last))[0];
    const backfill = this.pending()[0];
    // The daily round gets one search every ~8 minutes; the backfill fills the time between.
    const roundDue = due && (!this.lastRound || Date.now() - this.lastRound > 7.5 * MIN);
    if (roundDue) {
      this.lastRound = Date.now();
      await this.search(due.c, `${this.query(due.c)} when:2d`, 'collector');
      this.state.cycle[due.c.ticker] = Date.now();
      this.save();
      return backfill ? 10e3 : 60e3;
    }
    if (backfill) {
      const { c, month, start } = backfill;
      const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
      const iso = (d) => d.toISOString().slice(0, 10);
      const n = await this.search(c, `${this.query(c)} after:${iso(start)} before:${iso(end)}`, 'backfill');
      if (n !== null) {
        this.state.done[`${c.ticker}|${month}`] = n;
        if (!this.pending().length) this.state.completedAt = Date.now();
        this.save();
      }
      return this.gapMs();
    }
    return 60e3;
  }

  // The pause between backfill searches: doubles each time Google asks us to slow
  // down (up to 5 minutes) and shrinks slowly while it answers.
  gapMs() { return Math.round(Math.max(10e3, Math.min(300e3, this.state.gap || 10e3))); }

  // Runs one Google News search and keeps the headlines that really name the
  // instrument. null when the search failed.
  async search(c, q, origin) {
    this.busy = true;
    try {
      const res = await fetch(gnewsUrl(q), { headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml;q=0.9, */*;q=0.8' }, signal: AbortSignal.timeout(20000) });
      this.state.requests++;
      this.state.lastAt = Date.now();
      if (res.status === 429 || res.status === 503 || res.status === 403) {
        this.state.blockedUntil = Date.now() + 60 * MIN;
        this.state.gap = Math.min(300e3, this.gapMs() * 2);
        this.state.blocks = (this.state.blocks || 0) + 1;
        this.state.lastError = `Google News answered ${res.status}; paused for an hour, then one search every ${Math.round(this.state.gap / 1000)} s`;
        this.log(`collector: ${this.state.lastError}`);
        this.save();
        return null;
      }
      if (!res.ok) { this.state.lastError = `HTTP ${res.status} for ${c.ticker}`; return null; }
      const items = parseFeed(await res.text(), { id: `gn-${c.ticker}`, section: 'markets', name: 'Google News', query: q });
      const names = (c.names || [c.name]).map((s) => s.toLowerCase());
      let n = 0;
      for (const it of items) {
        if (!it.at) continue;
        const lower = it.title.toLowerCase();
        if (c.not && c.not.some((w) => lower.includes(w))) continue;
        const detected = this.companies.detect(it.id, it.title);
        const own = detected.some((d) => d.ticker === c.ticker) || names.some((nm) => lower.includes(nm));
        const a = this.guess(it);
        const ev = { id: it.id, at: it.at, title: it.title, source: it.source, link: it.link, impact: a.impact, method: a.method, origin };
        if (own && this.events.add(c.ticker, ev)) n++;
        for (const d of detected) if (d.ticker !== c.ticker) this.events.add(d.ticker, ev);
      }
      this.state.found += n;
      this.state.lastError = '';
      this.state.gap = Math.max(10e3, this.gapMs() * 0.98);
      return n;
    } catch (e) {
      this.state.lastError = `${c.ticker}: ${e.message}`;
      return null;
    } finally {
      this.busy = false;
    }
  }

  view() {
    return {
      ...this.progress(),
      requests: this.state.requests,
      found: this.state.found,
      lastAt: this.state.lastAt,
      lastError: this.state.lastError,
      blockedUntil: this.state.blockedUntil > Date.now() ? this.state.blockedUntil : null,
      roundDone: this.companies.list.filter((c) => Date.now() - (this.state.cycle[c.ticker] || 0) < 24 * 3600e3).length,
      instruments: this.companies.list.length,
      completedAt: this.state.completedAt,
      paused: this.paused,
      gapSec: Math.round(this.gapMs() / 1000),
      blocks: this.state.blocks || 0,
      deferred: this.state.deferred || 0,
    };
  }
}

module.exports = { TAIL_DAYS, yahoo, PriceStore, EventStore, NewsArchive, IntradayStore, CommunityLog, Collector, safe, normTitle };
