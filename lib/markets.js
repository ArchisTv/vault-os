'use strict';
// Companies named in headlines: which listed company, its share price, and
// what the StockTwits community says about it. Community sentiment is what
// posters tagged their own messages, not a forecast; the dashboard says so.
// Free, keyless sources only. Every lookup is cached on disk and paced, and a
// failed lookup is stored as "no data" so it is not retried at once.

const fs = require('fs');
const { writeJson } = require('./fetchutil'); // through a temporary file: a crash never leaves half a file
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) VaultOS/1.0 (personal dashboard)';
const SYMBOL = /^[A-Z0-9^][A-Z0-9.\-^=]{0,14}$/;
const KINDS = new Set(['stock', 'etf', 'forex', 'crypto', 'commodity']);
const MIN = 60e3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---- detection ----------------------------------------------------------------

function loadCompanies(file, log) {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(file, 'utf8')).companies || []; } catch (e) { log(`markets: cannot read ${path.basename(file)}: ${e.message}`); }
  return list.filter((c) => c && c.name && SYMBOL.test(String(c.ticker || '')) && Array.isArray(c.match) && c.match.length).map((c) => ({
    name: String(c.name),
    ticker: c.ticker,
    kind: KINDS.has(c.kind) ? c.kind : 'stock',
    watch: c.watch === true,
    names: c.match.map(String),
    // The instrument's own Google News search (history.js); built from the first name when absent.
    query: typeof c.query === 'string' && c.query.trim() ? c.query.trim().slice(0, 120) : null,
    stocktwits: c.stocktwits === false ? null : SYMBOL.test(String(c.stocktwits || '')) ? c.stocktwits : c.ticker.includes('.') ? null : c.ticker,
    // Names are case-sensitive whole words; a trailing 's / ’s is allowed.
    re: new RegExp(`(?<![\\p{L}\\p{N}&])(?:${c.match.map(esc).join('|')})(?:['’]s)?(?![\\p{L}\\p{N}&])`, 'u'),
    not: (c.not || []).map((w) => String(w).toLowerCase()),
  }));
}

class Companies {
  constructor(file, log) {
    this.list = loadCompanies(file, log);
    this.byTicker = new Map();
    for (const c of this.list) {
      this.byTicker.set(c.ticker, c);
      if (c.stocktwits) this.byTicker.set(c.stocktwits, c);
    }
    this.memo = new Map();
  }

  // Companies named in a headline: from the name list, from $CASHTAGS of known
  // tickers, and from exchange notation such as "(NASDAQ: XYZ)".
  detect(id, text) {
    if (this.memo.has(id)) return this.memo.get(id);
    const found = new Map();
    const lower = text.toLowerCase();
    for (const c of this.list) {
      if (c.re.test(text) && !c.not.some((w) => lower.includes(w))) found.set(c.ticker, c);
    }
    for (const m of text.matchAll(/\$([A-Z]{1,5})(?![A-Za-z0-9])/g)) {
      const c = this.byTicker.get(m[1]);
      if (c) found.set(c.ticker, c);
    }
    for (const m of text.matchAll(/\((?:NYSE|NASDAQ|Nasdaq|NYSE American|AMEX)\s*:\s*([A-Z]{1,5})\)/g)) {
      const c = this.byTicker.get(m[1]) || { name: m[1], ticker: m[1], stocktwits: m[1], kind: 'stock' };
      found.set(c.ticker, c);
    }
    const out = [...found.values()].map((c) => ({ name: c.name, ticker: c.ticker, stocktwits: c.stocktwits || null, kind: c.kind || 'stock' }));
    this.memo.set(id, out);
    if (this.memo.size > 5000) this.memo.delete(this.memo.keys().next().value);
    return out;
  }
}

// ---- sources ------------------------------------------------------------------

class HttpError extends Error {
  constructor(status) { super(`HTTP ${status}`); this.status = status; }
}

async function getJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new HttpError(res.status);
  return res.json();
}

const pct = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b ? Math.round(((a - b) / b) * 10000) / 100 : null);

// Yahoo Finance chart endpoint: last price, change against the previous close
// and against five trading sessions back.
async function fetchQuote(ticker) {
  const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=1mo&interval=1d`);
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  const m = r && r.meta;
  if (!m || !Number.isFinite(m.regularMarketPrice)) throw new Error('no price');
  const closes = ((r.indicators && r.indicators.quote && r.indicators.quote[0] && r.indicators.quote[0].close) || []).filter(Number.isFinite);
  const price = m.regularMarketPrice;
  const prev = closes.length >= 2 ? closes[closes.length - 2] : null;
  const week = closes.length >= 6 ? closes[closes.length - 6] : null;
  return {
    price,
    currency: String(m.currency || '').slice(0, 6),
    exchange: String(m.fullExchangeName || m.exchangeName || '').slice(0, 40),
    dayPct: pct(price, prev),
    weekPct: pct(price, week),
    asOf: Number.isFinite(m.regularMarketTime) ? m.regularMarketTime * 1000 : null,
    source: 'Yahoo Finance',
  };
}

// StockTwits public symbol stream: the 30 newest messages. Authors may tag a
// message Bullish or Bearish; the share is counted over tagged messages only.
// screen(symbol, msgs) → { kept, excluded } (fraud.js): bot, pump and promotion posts are not counted.
async function fetchSentiment(symbol, screen = null) {
  const j = await getJson(`https://api.stocktwits.com/api/2/streams/symbol/${encodeURIComponent(symbol)}.json`);
  const all = Array.isArray(j && j.messages) ? j.messages : [];
  let msgs = all;
  let excluded = [];
  if (screen) { try { const r = screen(symbol, all); msgs = r.kept; excluded = r.excluded; } catch { msgs = all; } }
  let bullish = 0;
  let bearish = 0;
  let oldest = null;
  for (const m of msgs) {
    const tag = m && m.entities && m.entities.sentiment && m.entities.sentiment.basic;
    if (tag === 'Bullish') bullish++;
    else if (tag === 'Bearish') bearish++;
    const at = Date.parse(m && m.created_at);
    if (Number.isFinite(at) && (oldest === null || at < oldest)) oldest = at;
  }
  const why = {};
  for (const e of excluded) for (const w of e.why) why[w] = (why[w] || 0) + 1;
  return { symbol, bullish, bearish, tagged: bullish + bearish, messages: all.length, counted: msgs.length, excluded: excluded.length, excludedWhy: Object.entries(why).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w, n]) => `${n} ${w}`), since: oldest, source: 'StockTwits' };
}

// ---- cache and pacing ---------------------------------------------------------

class Markets {
  constructor({ config, appDir, dataDir, log, onUpdate }) {
    this.cfg = { enabled: true, maxSymbols: 50, quoteMinutes: 15, sentimentMinutes: 60, retryMinutes: 30, pauseMs: 500, ...(config.markets || {}) };
    this.log = log;
    this.onUpdate = onUpdate;
    this.companies = new Companies(path.join(appDir, this.cfg.companiesFile || 'companies.json'), log);
    this.file = path.join(dataDir, 'markets.json');
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* first run */ }
    this.quotes = saved.quotes || {};
    this.sentiment = saved.sentiment || {};
    this.updating = false;
    this.updatedAt = saved.updatedAt || null;
    this.blocked = {};
    this.screenPosts = null; // set by the server: the fraud screen for StockTwits posts
  }

  save() {
    const cutoff = Date.now() - 2 * 864e5;
    for (const store of [this.quotes, this.sentiment]) {
      for (const k of Object.keys(store)) if (!(store[k].at > cutoff)) delete store[k];
    }
    try { writeJson(this.file, { quotes: this.quotes, sentiment: this.sentiment, updatedAt: this.updatedAt }); } catch (e) { this.log(`could not save markets: ${e.message}`); }
  }

  stale(entry, okMinutes) {
    if (!entry) return true;
    const ttl = (entry.data ? okMinutes : this.cfg.retryMinutes) * MIN;
    return Date.now() - entry.at > ttl;
  }

  async lookup(store, key, source, fn) {
    if (this.blocked[source] > Date.now()) return false;
    try {
      store[key] = { data: await fn(key), at: Date.now() };
    } catch (e) {
      const status = e.status;
      // Rate limited or refused: leave this source alone for a while.
      if (status === 429 || status === 403) this.blocked[source] = Date.now() + 20 * MIN;
      store[key] = { data: null, error: status === 404 ? 'not listed there' : status === 429 ? 'rate limited' : String(e.message || e).slice(0, 80), at: Date.now() };
    }
    return true;
  }

  // companies: [{ticker, stocktwits}] ranked most-mentioned first.
  async update(companies) {
    if (!this.cfg.enabled || this.updating) return;
    this.updating = true;
    let done = 0;
    try {
      for (const c of companies.slice(0, this.cfg.maxSymbols)) {
        let asked = false;
        if (this.stale(this.quotes[c.ticker], this.cfg.quoteMinutes)) {
          asked = (await this.lookup(this.quotes, c.ticker, 'yahoo', fetchQuote)) || asked;
          await sleep(this.cfg.pauseMs);
        }
        if (c.stocktwits && this.stale(this.sentiment[c.stocktwits], this.cfg.sentimentMinutes)) {
          asked = (await this.lookup(this.sentiment, c.stocktwits, 'stocktwits', (k) => fetchSentiment(k, this.screenPosts))) || asked;
          await sleep(this.cfg.pauseMs);
        }
        if (asked && ++done % 10 === 0) this.onUpdate();
      }
      this.updatedAt = Date.now();
      this.save();
    } finally {
      this.updating = false;
      if (done) this.onUpdate();
    }
    const failed = companies.slice(0, this.cfg.maxSymbols).filter((c) => this.quotes[c.ticker] && !this.quotes[c.ticker].data).length;
    if (failed) this.log(`markets: no price for ${failed} of ${Math.min(companies.length, this.cfg.maxSymbols)} companies`);
  }

  // What the dashboard shows for each ticker. null = not looked up yet.
  view(companies) {
    const out = {};
    for (const c of companies) {
      const q = this.quotes[c.ticker];
      const s = c.stocktwits ? this.sentiment[c.stocktwits] : null;
      out[c.ticker] = {
        quote: q ? { ...(q.data || {}), error: q.data ? null : q.error, checked: q.at } : null,
        sentiment: !c.stocktwits ? { none: true } : s ? { ...(s.data || {}), error: s.data ? null : s.error, checked: s.at } : null,
      };
    }
    return out;
  }

  meta() {
    return { enabled: this.cfg.enabled, updating: this.updating, updatedAt: this.updatedAt, maxSymbols: this.cfg.maxSymbols };
  }
}

module.exports = { Markets, Companies, fetchQuote, fetchSentiment };
