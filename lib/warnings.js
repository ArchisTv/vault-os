'use strict';
// Scam warnings from official sources: confirmed warnings, never guesses. Each
// source was checked to exist and answer (2026-11-23). Kept in data/warnings.json,
// at most 300, the newest first, for 120 days. Shown in News and the Overview, and
// flagged when a warning names one of the owner's businesses, places or markets.
//
// Sources (as of 2026-11-23):
//   - Latvijas Banka: its list of providers not licensed for investment services in
//     Latvia, and its page of warnings about named providers and their websites (HTML).
//   - ESMA: its news feed, only items about warnings, unauthorised firms or scams.
//   - Europol: its newsroom feed, only fraud and scam items.
//   - Valsts policija: its news page (no feed), only fraud items (krāpšana).
//   - PTAC: its news feed, only warnings (blocked shops, unfair traders, scams).
//   - CERT.LV: its feed, only phishing, scam and fraud warnings.
// IOSCO I-SCAN refuses automated reading (HTTP 403), so it is linked, not read.

const path = require('path');
const crypto = require('crypto');
const { fetchText, readJson, writeJson } = require('./fetchutil');
const { parseFeed } = require('./news');

const UA_HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) VaultOS/1.0 (personal feed reader)', 'Accept-Language': 'lv,en;q=0.9' };
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
const LB_BASE = 'https://www.bank.lv/darbibas-jomas/klientu-aizsardziba/uzmanies-no-krapniekiem/bridinajumi-par-nelicencetiem-pakalpojumu-sniedzejiem/';

const SOURCES = [
  { id: 'lb-invest', name: 'Latvijas Banka', what: 'Providers not licensed to offer investment services in Latvia', url: `${LB_BASE}nav-sanemusi-atbilstosu-licenci-vai-atlauju-ieguldijumu-pakalpojumu-sniegsanai`, kind: 'lb-list' },
  { id: 'lb-warn', name: 'Latvijas Banka', what: 'Its warnings about named unlicensed providers and their websites', url: LB_BASE.slice(0, -1), kind: 'lb-warn' },
  { id: 'esma', name: 'ESMA', what: 'EU securities regulator: warnings and unauthorised firms', url: 'https://www.esma.europa.eu/rss.xml', kind: 'rss', only: /(warn|unauthori[sz]ed|scam|fraud|impersonat|clone|investor alert)/i },
  { id: 'europol', name: 'Europol', what: 'EU police agency: fraud operations and warnings', url: 'https://www.europol.europa.eu/rss.xml', kind: 'rss', only: /(fraud|scam|phish|investment|call cent|money mule|crypto)/i },
  { id: 'vp', name: 'Valsts policija', what: 'State Police of Latvia: fraud news', url: 'https://www.vp.gov.lv/lv/jaunumi', kind: 'vp', only: /(krāp|krapn|pikšķer|viltus|ieguld|kripto|piesardz|brīdin)/i },
  { id: 'ptac', name: 'PTAC', what: 'Consumer Rights Protection Centre: blocked shops and unfair traders', url: 'https://www.ptac.gov.lv/lv/rss/articles', kind: 'rss', only: /(bloķē|uzmanī|krāp|negodīg|brīdin|viltus|aizliedz)/i },
  { id: 'cert', name: 'CERT.LV', what: 'Latvia’s IT security incident response team: phishing and scam warnings', url: 'https://cert.lv/lv/feed/rss/all', kind: 'rss', only: /(krāp|pikšķer|viltus|brīdin|phish|scam|ļaunatūr|uzmanī)/i },
];

// The company names in a Latvijas Banka list page: the lines between "Uzņēmumu saraksts" and the page's feedback box.
function parseLbList(html) {
  const body = html.slice(html.indexOf('<body'));
  const lines = body.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, '\n')
    .split('\n').map((x) => x.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()).filter((x) => x.length > 1);
  const a = lines.findIndex((l) => /^Uzņēmumu saraksts/i.test(l));
  if (a < 0) return { names: [], updated: null };
  const b = lines.findIndex((l, i) => i > a && /^Cik noderīga/i.test(l));
  const names = lines.slice(a + 1, b > a ? b : a + 80).filter((l) => l.length < 90);
  const up = lines.findIndex((l) => /^Aktualizēts$/i.test(l));
  const m = up >= 0 ? /(\d{2})\.(\d{2})\.(\d{4})/.exec(lines[up + 1] || '') : null;
  return { names, updated: m ? `${m[3]}-${m[2]}-${m[1]}` : null };
}

// Latvijas Banka's warnings page: one <article> per warning, with its date, title and the websites named.
function parseLbWarn(html) {
  const out = [];
  for (const a of html.match(/<article[\s\S]*?<\/article>/gi) || []) {
    const href = /href="([^"]*bridina[^"]*)"/i.exec(a);
    const title = /<h4[^>]*>([\s\S]*?)<\/h4>/i.exec(a);
    if (!href || !title) continue;
    const t = title[1].replace(/<[^>]*>/g, ' ').replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    const intro = (/<p class="intro-text">([\s\S]*?)<\/p>/i.exec(a) || [])[1] || '';
    const d = /datetime="([^"]+)"/.exec(a);
    const names = [...t.matchAll(/["“”„]([^"“”„]{2,60})["“”„]/g)].map((m) => m[1].trim());
    const sites = [...new Set([...intro.matchAll(/https?:\/\/(?:www\.)?([a-z0-9.-]+\.[a-z]{2,})/gi)].map((m) => m[1].toLowerCase()))];
    out.push({ title: t, link: new URL(href[1], 'https://www.bank.lv/').href, at: d ? Date.parse(d[1].replace(' ', 'T')) : null, names, sites, desc: intro.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240) });
  }
  return out;
}

// The State Police news page: title, link and time of each item.
function parseVp(html) {
  const out = [];
  const re = /href="(\/lv\/jaunums\/[^"]+)"[^>]*>([\s\S]{0,400}?)<\/a>/g;
  const seen = new Set();
  let m;
  while ((m = re.exec(html))) {
    const title = m[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!title || seen.has(m[1])) continue;
    seen.add(m[1]);
    const rest = html.slice(m.index, m.index + 3000);
    const d = /datetime="([^"]+)"/.exec(rest);
    out.push({ title, link: `https://www.vp.gov.lv${m[1]}`, at: d ? Date.parse(d[1]) : null });
  }
  return out;
}

class Warnings {
  constructor({ dataDir, log }) {
    this.log = log;
    this.file = path.join(dataDir, 'warnings.json');
    const saved = readJson(this.file, {}) || {};
    this.items = Array.isArray(saved.items) ? saved.items : [];
    this.sources = saved.sources || {}; // id → { at, ok, n, error, updated }
    this.updatedAt = saved.updatedAt || null;
    this.refreshing = false;
  }

  save() {
    const cutoff = Date.now() - 120 * 864e5;
    // Latvijas Banka's names stay while they are on its list; dated items go after 120 days.
    this.items = this.items.filter((w) => w.kind === 'unlicensed' || (w.at || w.seen) > cutoff)
      .sort((a, b) => (b.at || b.seen) - (a.at || a.seen)).slice(0, 300);
    try { writeJson(this.file, { items: this.items, sources: this.sources, updatedAt: this.updatedAt }); } catch (e) { this.log(`warnings: could not save: ${e.message}`); }
  }

  async readSource(src) {
    const text = await fetchText(src.url, { timeoutMs: 20000, headers: UA_HEADERS });
    if (src.kind === 'lb-list') {
      const { names, updated } = parseLbList(text);
      if (!names.length) throw new Error('no names found on the page (its layout may have changed)');
      return { updated, items: names.map((name) => ({ id: hash(`${src.id}|${name}`), kind: 'unlicensed', title: `${name}: not licensed in Latvia for investment services`, name, names: [name], link: src.url, at: updated ? Date.parse(updated) : null })) };
    }
    if (src.kind === 'lb-warn') {
      const rows = parseLbWarn(text);
      if (!rows.length) throw new Error('no warnings found on the page (its layout may have changed)');
      return { items: rows.map((r) => ({ id: hash(r.link), kind: 'unlicensed', title: r.title, name: r.names[0] || null, names: r.names, sites: r.sites, link: r.link, at: r.at, desc: r.desc })) };
    }
    const rows = src.kind === 'vp' ? parseVp(text) : parseFeed(text, { id: src.id, section: 'warnings', name: src.name }).map((it) => ({ title: it.title, link: it.link, at: it.at, desc: it.desc }));
    if (!rows.length) throw new Error('no items in the feed');
    return { items: rows.filter((r) => src.only.test(r.title)).map((r) => ({ id: hash(r.link || r.title), kind: 'warning', title: r.title, link: r.link, at: r.at, desc: String(r.desc || '').slice(0, 240) })) };
  }

  async refresh() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const byId = new Map(this.items.map((w) => [w.id, w]));
      for (const src of SOURCES) {
        try {
          const { items, updated } = await this.readSource(src);
          if (src.kind === 'lb-list') {
            // The list is the truth: names taken off it are dropped.
            for (const [id, w] of byId) if (w.source === src.id && !items.some((x) => x.id === id)) byId.delete(id);
          }
          for (const it of items) byId.set(it.id, { ...(byId.get(it.id) || { seen: Date.now() }), ...it, source: src.id, sourceName: src.name });
          this.sources[src.id] = { at: Date.now(), ok: true, n: items.length, updated: updated || null };
        } catch (e) {
          this.sources[src.id] = { ...(this.sources[src.id] || {}), at: Date.now(), ok: false, error: String(e.message || e).slice(0, 120) };
        }
      }
      this.items = [...byId.values()];
      this.updatedAt = Date.now();
      this.save();
      const bad = SOURCES.filter((s) => this.sources[s.id] && !this.sources[s.id].ok);
      if (bad.length) this.log(`warnings: ${bad.length} source(s) failed: ${bad.map((s) => `${s.name} (${this.sources[s.id].error})`).join('; ')}`);
    } finally {
      this.refreshing = false;
    }
  }

  // Names of unlicensed providers, for the fraud screen: a headline, video or post naming one is flagged.
  unlicensed() { return this.items.filter((w) => w.kind === 'unlicensed' && (w.name || (w.sites && w.sites.length))); }

  // touches: (text) → [labels of the owner's businesses, places or markets it names]
  view(touches = () => []) {
    return {
      updatedAt: this.updatedAt,
      refreshing: this.refreshing,
      sources: SOURCES.map((s) => ({ id: s.id, name: s.name, what: s.what, url: s.url, ...(this.sources[s.id] || {}) })),
      unavailable: [{ name: 'IOSCO I-SCAN', url: 'https://www.iosco.org/i-scan/', why: 'refuses automated reading (HTTP 403); search it by hand' }],
      items: this.items.map((w) => ({ ...w, touches: touches(`${w.title} ${w.desc || ''}`) })),
    };
  }
}

module.exports = { Warnings, SOURCES, parseLbList, parseLbWarn, parseVp };
