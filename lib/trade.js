'use strict';
// What a country sells abroad and buys from abroad, by product group (the 97
// chapters of the Harmonized System), from UN Comtrade's free public API:
// the five largest and five smallest exports and imports, and the product
// groups where it buys far more than it sells. Fetched when a country is
// opened, then kept for 30 days. Values are in US dollars, goods only.

const fs = require('fs');
const path = require('path');
const { fetchJson, readJson, writeJson, sleep } = require('./fetchutil');

const BASE = 'https://comtradeapi.un.org';

function summarize(rows, ref) {
  const total = rows.reduce((s, r) => s + r.value, 0);
  const named = rows
    .map((r) => ({ code: r.code, name: ref.chapters[r.code] || `HS chapter ${r.code}`, value: r.value, share: total ? (r.value / total) * 100 : 0 }))
    .sort((a, b) => b.value - a.value);
  return { total, chapters: named.length, top: named.slice(0, 5), bottom: named.slice(-5).reverse() };
}

// Product groups it imports far more of than it exports: where the country
// depends on others, and where a local producer or importer might find room.
function gaps(ex, im, ref) {
  const sold = new Map(ex.map((r) => [r.code, r.value]));
  return im
    .map((r) => ({ code: r.code, name: ref.chapters[r.code] || `HS chapter ${r.code}`, imports: r.value, exports: sold.get(r.code) || 0 }))
    .map((r) => ({ ...r, net: r.imports - r.exports }))
    .filter((r) => r.net > 0)
    .sort((a, b) => b.net - a.net)
    .slice(0, 5);
}

class Trade {
  constructor({ dataDir, log }) {
    this.dir = path.join(dataDir, 'trade');
    fs.mkdirSync(this.dir, { recursive: true });
    this.log = log;
    this.refFile = path.join(this.dir, 'reference.json');
    this.ref = readJson(this.refFile, null);
    this.queue = Promise.resolve();
    this.lastCall = 0;
    this.pending = new Map();
  }

  // Country codes (UN M49) and the names of the 97 product chapters.
  async reference() {
    if (this.ref && Date.now() - this.ref.at < 90 * 864e5) return this.ref;
    const rep = await fetchJson(`${BASE}/files/v1/app/reference/Reporters.json`, { timeoutMs: 60000 });
    const hs = await fetchJson(`${BASE}/files/v1/app/reference/HS.json`, { timeoutMs: 120000 });
    const m49 = {};
    for (const r of rep.results || []) if (r.reporterCodeIsoAlpha3 && !r.isGroup) m49[r.reporterCodeIsoAlpha3] = r.reporterCode;
    const chapters = {};
    for (const c of hs.results || []) if (/^\d\d$/.test(c.id)) chapters[c.id] = String(c.text).replace(/^\d\d\s*-\s*/, '');
    this.ref = { at: Date.now(), m49, chapters };
    writeJson(this.refFile, this.ref);
    return this.ref;
  }

  // The public API answers only a few calls a minute, so calls wait their turn.
  call(url) {
    const run = async () => {
      const wait = this.lastCall + 2500 - Date.now();
      if (wait > 0) await sleep(wait);
      this.lastCall = Date.now();
      return fetchJson(url, { timeoutMs: 60000 });
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async flow(code, year, flow) {
    const url = `${BASE}/public/v1/preview/C/A/HS?reporterCode=${code}&period=${year}&partnerCode=0&flowCode=${flow}&cmdCode=AG2&maxRecords=500`;
    let j;
    try {
      j = await this.call(url);
    } catch (e) {
      if (!/429/.test(e.message)) throw e;
      await sleep(15000);
      j = await this.call(url);
    }
    return (j.data || [])
      .filter((r) => /^\d\d$/.test(String(r.cmdCode)) && Number.isFinite(r.primaryValue) && r.primaryValue > 0)
      .map((r) => ({ code: String(r.cmdCode), value: r.primaryValue }));
  }

  cached(iso3) {
    return readJson(path.join(this.dir, `${String(iso3).replace(/[^A-Z]/g, '')}.json`), null);
  }

  async country(iso3) {
    const id = String(iso3).replace(/[^A-Z]/g, '').slice(0, 3);
    const file = path.join(this.dir, `${id}.json`);
    const saved = readJson(file, null);
    if (saved && Date.now() - saved.at < (saved.none ? 7 : 30) * 864e5) return saved;
    if (this.pending.has(id)) return this.pending.get(id);
    const p = (async () => {
      const ref = await this.reference();
      const code = ref.m49[id];
      if (!code) return { at: Date.now(), iso3: id, none: 'UN Comtrade has no trade data for this country.' };
      const thisYear = new Date().getFullYear();
      for (const year of [thisYear - 1, thisYear - 2, thisYear - 3]) {
        const ex = await this.flow(code, year, 'X');
        if (!ex.length) continue;
        const im = await this.flow(code, year, 'M');
        const out = { at: Date.now(), iso3: id, year, exports: summarize(ex, ref), imports: summarize(im, ref), gaps: gaps(ex, im, ref), source: `UN Comtrade, ${year}, goods by HS chapter, US dollars` };
        writeJson(file, out);
        return out;
      }
      const none = { at: Date.now(), iso3: id, none: 'UN Comtrade has no yearly trade figures for the last three years.' };
      writeJson(file, none);
      return none;
    })().finally(() => this.pending.delete(id));
    this.pending.set(id, p);
    return p;
  }
}

module.exports = { Trade };
