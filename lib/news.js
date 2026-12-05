'use strict';
// Live news: reads RSS feeds, marks which business each headline touches,
// and rates its impact — first by a keyword guess, then by Claude on request.

const crypto = require('crypto');
const fs = require('fs');
const { writeJson } = require('./fetchutil'); // through a temporary file: a crash never leaves half a file
const path = require('path');
const { runOnce } = require('./claude');
const { Markets } = require('./markets');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) VaultOS/1.0 (personal feed reader)';
const IMPACTS = new Set(['positive', 'negative', 'neutral']);
const SCALES = new Set(['local', 'national', 'global']);

const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k[0] === '#') {
      const cp = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : m;
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[k];
  });
}

function inner(block, name) {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(block);
  return m ? m[1] : '';
}

// Feed text to plain text: CDATA unwrapped, entities decoded, tags removed.
function text(s) {
  let t = s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  t = decode(t).replace(/<[^>]+>/g, ' ');
  return decode(t).replace(/\s+/g, ' ').trim();
}

// Google News searches default to the Latvian edition; "edition": "en-US" picks another.
function feedUrl(feed) {
  if (feed.url) return feed.url;
  const q = encodeURIComponent(feed.query);
  const m = /^([a-z]{2})-([A-Z]{2})$/.exec(feed.edition || '');
  if (!m) return `https://news.google.com/rss/search?q=${q}&hl=lv&gl=LV&ceid=LV:lv`;
  return `https://news.google.com/rss/search?q=${q}&hl=${m[1]}-${m[2]}&gl=${m[2]}&ceid=${m[2]}:${m[1]}`;
}

function parseFeed(xml, feed) {
  const blocks = xml.match(/<item\b[\s\S]*?<\/item>/gi) || xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];
  return blocks.slice(0, 80).map((b) => {
    let title = text(inner(b, 'title'));
    let link = text(inner(b, 'link'));
    if (!/^https?:\/\//i.test(link)) {
      const m = /<link\b[^>]*href="([^"]+)"/i.exec(b);
      link = m ? decode(m[1]) : '';
    }
    const at = Date.parse(text(inner(b, 'pubDate') || inner(b, 'published') || inner(b, 'updated') || inner(b, 'dc:date')));
    const publisher = text(inner(b, 'source'));
    if (publisher && title.endsWith(` - ${publisher}`)) title = title.slice(0, -(publisher.length + 3));
    return {
      id: hash(link || title),
      feed: feed.id,
      section: feed.section,
      title,
      link,
      at: Number.isFinite(at) ? at : null,
      source: publisher || feed.name,
      via: publisher ? feed.name : '',
      query: feed.query || '',
      desc: feed.query ? '' : text(inner(b, 'description') || inner(b, 'summary')).slice(0, 300),
    };
  }).filter((it) => it.title && /^https?:\/\//i.test(it.link));
}

async function fetchFeedOnce(feed) {
  const res = await fetch(feedUrl(feed), {
    // Feed types first, anything else last. (Euronews' own feed answered 406 to
    // feed readers whenever its cache was empty, whatever was accepted, so
    // config.json reads Euronews through a Google News search instead.)
    headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.8', 'Accept-Language': 'lv,en;q=0.9' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    // For the server log only: which cache answered, and how old its copy was.
    err.detail = ['x-cache', 'age', 'x-served-by'].map((k) => (res.headers.get(k) ? `${k} ${res.headers.get(k)}` : '')).filter(Boolean).join(', ');
    throw err;
  }
  const items = parseFeed(await res.text(), feed);
  if (!items.length) throw new Error('no headlines in the feed');
  return items;
}

// One retry after a pause: some feeds fail now and then and answer a moment
// later (Euronews' server sends HTTP 406 every few reads, then works again).
async function fetchFeed(feed) {
  try {
    return await fetchFeedOnce(feed);
  } catch {
    await new Promise((r) => setTimeout(r, 4000));
    return fetchFeedOnce(feed);
  }
}

// Keywords match at the start of a word, so stems catch Latvian endings.
// "=word" and short all-caps acronyms (PVN, VID) must match the whole word.
const kwCache = new Map();
function kwRegex(k) {
  if (!kwCache.has(k)) {
    const exact = k.startsWith('=') || (k.length <= 4 && k === k.toUpperCase() && /\p{Lu}/u.test(k));
    const word = k.replace(/^=/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    kwCache.set(k, new RegExp(`(?<![\\p{L}\\p{N}])${word}${exact ? '(?![\\p{L}\\p{N}])' : ''}`, 'iu'));
  }
  return kwCache.get(k);
}
const hits = (hay, list) => (list || []).filter((k) => kwRegex(k).test(hay)).map((k) => k.replace(/^=/, ''));

// ---- biggest stories: the same story told by several sources ---------------------------

// Words that say nothing about which story a headline tells (English and Latvian,
// written without diacritics because headlines are compared that way).
const STOP = new Set(('a an the and or but of to in on at for from by with about after before over under into out up '
  + 'down off as is are was were be been it its this that these those he she they we you his her their our your not no '
  + 'new says said say will would could can may might has have had do does did than then there here who what when where '
  + 'why how all any more most other some such only own same so too very just also amid vs via per live update news '
  + 'un ar par no uz ir bija bus kas ka lai ari vai to ta tie tas sis si pie pec pret lidz starp kur jau vel tikai bet '
  + 'gan nav jo tad var ari ir kads kada').split(' '));

// A headline's telling words: lower case, no diacritics, no stop words, cut to six
// letters so "Latvian"/"Latvia" and "Latvijas"/"Latvijā" count as one word.
function storyWords(text) {
  const out = new Set();
  for (const raw of String(text).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').split(/[^\p{L}\p{N}]+/u)) {
    if (!raw || STOP.has(raw)) continue;
    if (/^\d+$/.test(raw) ? raw.length < 2 : raw.length < 3) continue;
    out.add(raw.length > 6 ? raw.slice(0, 6) : raw);
  }
  return out;
}

// Groups headlines from the last `hours` that tell the same story. Words are
// weighted by rarity, so two headlines join only when they share rare words
// (names, places, specific things), not just "Latvia" and "government".
function clusterStories(items, now, hours = 36) {
  const recent = items.filter((it) => it.at && now - it.at < hours * 3600e3).sort((a, b) => b.at - a.at);
  const words = recent.map((it) => storyWords(it.title));
  const df = new Map();
  for (const w of words) for (const t of w) df.set(t, (df.get(t) || 0) + 1);
  const idf = (t) => Math.log((recent.length + 1) / (df.get(t) || 1));
  const clusters = [];
  recent.forEach((it, i) => {
    const w = words[i];
    if (w.size < 2) return;
    const weight = [...w].reduce((s, t) => s + idf(t), 0);
    let best = null;
    let bestSim = 0;
    for (const c of clusters) {
      let shared = 0;
      let sharedWeight = 0;
      for (const t of w) if (c.words.has(t)) { shared++; sharedWeight += idf(t); }
      if (shared < 2) continue;
      const sim = sharedWeight / Math.min(weight, c.weight);
      if (sim > bestSim) { bestSim = sim; best = c; }
    }
    if (best && bestSim >= 0.55) best.items.push(it);
    else clusters.push({ words: w, weight, items: [it] });
  });
  return clusters;
}

class News {
  constructor({ config, appDir, dataDir, log, onUpdate }) {
    this.cfg = config.news;
    this.log = log;
    this.onUpdate = onUpdate;
    // Sections group the feeds (by region); a feed without one joins the first.
    this.sections = (this.cfg.sections && this.cfg.sections.length ? this.cfg.sections : [{ id: 'news', label: 'News' }])
      .map((s) => ({ id: String(s.id), label: String(s.label || s.id) }));
    const ids = new Set(this.sections.map((s) => s.id));
    this.feeds = this.cfg.feeds.map((f) => ({ ...f, id: f.id || hash(feedUrl(f)), section: ids.has(f.section) ? f.section : this.sections[0].id }));
    this.markets = new Markets({ config, appDir, dataDir, log, onUpdate });
    this.file = path.join(dataDir, 'news.json');
    this.impactFile = path.join(dataDir, 'impact.json');
    const saved = this.read(this.file, {});
    this.items = saved.items || [];
    this.meta = saved.meta || { updatedAt: null, errors: [] };
    this.impact = this.read(this.impactFile, {});
    this.refreshing = false;
    this.analyzing = false;
    this.screen = null; // (items) → { kept, held, flags }, set by the server
    this.held = [];
    this.flags = new Map(); // id → caution from the fraud screen
    this.rating = false; // the local AI is rating headlines
  }

  read(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }

  write(file, data) {
    try { writeJson(file, data); } catch (e) { this.log(`could not save ${file}: ${e.message}`); }
  }

  guess(it) {
    const hay = `${it.title} ${it.desc}`;
    const pos = hits(hay, this.cfg.lexicon.positive);
    const neg = hits(hay, this.cfg.lexicon.negative);
    const score = pos.length - neg.length;
    return { impact: score > 0 ? 'positive' : score < 0 ? 'negative' : 'neutral', method: 'keywords', words: [...pos, ...neg] };
  }

  relevance(it) {
    const hay = `${it.title} ${it.desc}`;
    const out = [];
    for (const t of this.cfg.topics) {
      const found = hits(hay, t.keywords);
      if (found.length) out.push({ name: t.business, label: t.label || t.business, words: found });
    }
    return out;
  }

  async refresh() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      // Each feed has its own timeout and its own error; a feed that fails keeps
      // the headlines it gave last time, so one broken source never empties a section.
      const feeds = this.feeds;
      const results = await Promise.allSettled(feeds.map(fetchFeed));
      const errors = [];
      const all = [];
      results.forEach((r, i) => {
        const f = feeds[i];
        if (r.status === 'fulfilled') { all.push(...r.value); return; }
        errors.push({ feed: f.query ? `${f.name}: ${f.query}` : f.name, section: f.section, error: String((r.reason && r.reason.message) || r.reason), detail: (r.reason && r.reason.detail) || '' });
        all.push(...this.items.filter((it) => it.feed === f.id));
      });
      const cutoff = Date.now() - this.cfg.maxAgeDays * 864e5;
      const perSection = this.cfg.maxPerSection || 150;
      const seen = new Set();
      const count = {};
      let items = [];
      for (const it of all.sort((a, b) => (b.at || 0) - (a.at || 0))) {
        const tkey = it.title.toLocaleLowerCase('lv');
        if (seen.has(it.link) || seen.has(tkey) || (it.at && it.at < cutoff)) continue;
        if ((count[it.section] = (count[it.section] || 0) + 1) > perSection) continue;
        seen.add(it.link);
        seen.add(tkey);
        items.push(it);
      }
      // The fraud screen (fraud.js): what it leaves out is kept aside with its reasons, and shown on request.
      if (this.screen && items.length) {
        try { const r = this.screen(items); items = r.kept; this.held = r.held; this.flags = r.flags; } catch (e) { this.log(`news: the fraud screen failed: ${e.message}`); }
      }
      if (items.length || !this.items.length) this.items = items.slice(0, this.cfg.maxItems || 1200);
      // When every feed failed (offline), nothing was read: "updated" stays the last
      // time a feed answered, and triedAt says when it was last tried.
      const allFailed = feeds.length > 0 && errors.length === feeds.length;
      const prev = this.meta || {};
      this.meta = { updatedAt: allFailed ? prev.updatedAt || null : Date.now(), triedAt: Date.now(), allFailed, errors, feeds: feeds.length };
      this.write(this.file, { items: this.items, meta: this.meta });
      if (errors.length) this.log(`news: ${errors.length} feed(s) failed: ${errors.map((e) => `${e.feed} (${e.error}${e.detail ? `; ${e.detail}` : ''})`).join('; ')}`);
    } finally {
      this.refreshing = false;
      this.onUpdate();
    }
  }

  section(it) {
    return this.feeds.some((f) => f.section === it.section) ? it.section : this.sections[0].id;
  }

  companies(it) {
    return this.markets.companies.detect(it.id, `${it.title} ${it.desc}`);
  }

  // Companies in the current headlines, most-mentioned first, for price and sentiment lookups.
  mentioned() {
    const tally = new Map();
    for (const it of this.items) {
      for (const c of this.companies(it)) {
        const t = tally.get(c.ticker) || { ...c, n: 0, last: 0 };
        t.n++;
        t.last = Math.max(t.last, it.at || 0);
        tally.set(c.ticker, t);
      }
    }
    return [...tally.values()].sort((a, b) => b.n - a.n || b.last - a.last);
  }

  updateMarkets() {
    return this.markets.update(this.mentioned());
  }

  // The biggest stories now: headlines grouped by story, ranked by how many
  // different sources tell it, how recent it is, and how far its impact reaches
  // (Claude's "scale"). Only stories told by two or more sources count.
  topStories() {
    const key = `${this.meta.updatedAt}|${this.items.length}|${Object.keys(this.impact).length}`;
    if (this.topCache && this.topCache.key === key) return this.topCache.value;
    const now = Date.now();
    const rank = { global: 1.3, national: 1.1, local: 1 };
    const ranked = [];
    for (const c of clusterStories(this.items, now)) {
      const sources = [...new Set(c.items.map((it) => it.source))];
      if (sources.length < 2) continue;
      const rated = c.items.filter((it) => this.impact[it.id]);
      const ratings = rated.map((it) => this.impact[it.id]);
      const scale = ['global', 'national', 'local'].find((s) => ratings.some((r) => r.scale === s)) || null;
      // The headline shown: a rated one with a reason if there is one, else the newest.
      const rep = rated.find((it) => this.impact[it.id].why) || c.items[0];
      const a = this.impact[rep.id] || this.guess(rep);
      const votes = { positive: 0, negative: 0, neutral: 0 };
      for (const r of ratings) votes[r.impact]++;
      const impact = ratings.length ? Object.keys(votes).sort((x, y) => votes[y] - votes[x])[0] : a.impact;
      const latest = Math.max(...c.items.map((it) => it.at));
      const sections = [...new Set(c.items.map((it) => this.section(it)))];
      ranked.push({
        id: rep.id,
        title: rep.title,
        link: rep.link,
        at: latest,
        n: sources.length,
        sources: sources.slice(0, 6),
        sections,
        impact,
        method: ratings.some((r) => r.method === 'claude') ? 'claude' : ratings.length ? 'local' : 'keywords',
        scale,
        public: a.public || '',
        why: a.why || '',
        ids: c.items.map((it) => it.id),
        score: (sources.length * (rank[scale] || 1)) / (1 + (now - latest) / (12 * 3600e3)),
      });
    }
    ranked.sort((x, y) => y.score - x.score);
    const bySection = {};
    for (const s of this.sections) bySection[s.id] = ranked.filter((t) => t.sections[0] === s.id || t.sections.includes(s.id)).slice(0, 6);
    const value = { top: ranked.slice(0, 12), bySection, ranked };
    this.topCache = { key, value };
    return value;
  }

  view() {
    const mentioned = this.mentioned();
    const { top, bySection } = this.topStories();
    return {
      meta: { ...this.meta, refreshing: this.refreshing, analyzing: this.analyzing, rating: this.rating, model: this.cfg.model, markets: this.markets.meta(), held: this.held.length },
      sections: this.sections,
      top: top.map(({ score, ...t }) => t),
      topBySection: Object.fromEntries(Object.entries(bySection).map(([k, list]) => [k, list.map(({ score, ...t }) => t)])),
      markets: this.markets.view(mentioned),
      items: this.items.map((it) => ({
        ...it,
        section: this.section(it),
        companies: this.companies(it).map(({ name, ticker, kind }) => ({ name, ticker, kind })),
        relevance: this.relevance(it),
        analysis: this.impact[it.id] || this.guess(it),
        fraud: this.flags.get(it.id) || null,
      })),
    };
  }

  // The rating instructions, shared by Claude and the local AI so their answers compare.
  // one: a single headline answered as one JSON object (small models keep that format better).
  ratePrompt(businesses, batch, one = false) {
    const names = businesses.map((b) => b.name);
    return [
      'You rate news headlines from Latvia and around the world for a small-business owner in Latvia.',
      '',
      'Their businesses:',
      ...businesses.map((b) => `- ${b.name}: ${b.summary}`),
      '',
      `For ${one ? 'the' : 'each numbered'} headline decide:`,
      '- impact: its social impact on the people it concerns, "positive", "negative" or "neutral"',
      '- scale: how far that impact reaches, "local", "national" or "global"',
      '- public: who among the public is affected, at most 10 words',
      `- businesses: which of these businesses it could affect (${names.join('; ')}), each with effect "positive", "negative" or "neutral"; [] when none`,
      '- why: one short plain sentence in English',
      '',
      one ? 'Reply with only one JSON object, no other text:' : 'Reply with only a JSON array, no other text:',
      one ? '{"impact":"neutral","scale":"national","public":"...","businesses":[{"name":"...","effect":"negative"}],"why":"..."}'
        : '[{"i":1,"impact":"neutral","scale":"national","public":"...","businesses":[{"name":"...","effect":"negative"}],"why":"..."}]',
      '',
      one ? 'Headline:' : 'Headlines:',
      ...batch.map((it, i) => `${one ? '' : `${i + 1}. `}[${it.sectionLabel || (this.sections.find((s) => s.id === this.section(it)) || {}).label} · ${it.source}] ${it.title}${it.desc ? ` — ${it.desc.slice(0, 160)}` : ''}`),
    ].join('\n');
  }

  // One rating row from either model, checked against the allowed values.
  rowOf(row, names, method) {
    if (!row || !IMPACTS.has(row.impact)) return null;
    return {
      impact: row.impact,
      method,
      scale: SCALES.has(row.scale) ? row.scale : null,
      public: String(row.public || '').slice(0, 120),
      why: String(row.why || '').slice(0, 240),
      businesses: (Array.isArray(row.businesses) ? row.businesses : [])
        .filter((x) => x && names.includes(x.name) && IMPACTS.has(x.effect))
        .map((x) => ({ name: x.name, effect: x.effect })),
      at: Date.now(),
    };
  }

  // The local AI rates headlines nobody has rated yet, one per call, marked "local".
  // Claude may still rate them later; its rating then replaces the local one.
  // items: rate these instead (the comparison), keep: false leaves impact.json alone.
  async rateLocal(businesses, localai, { n = 8, items = null, keep = true, owner = false } = {}) {
    if (!localai || !localai.enabled || this.rating) return { rated: 0, rows: [] };
    this.rating = true;
    const names = businesses.map((b) => b.name);
    const todo = items || this.items.filter((it) => !this.impact[it.id]).slice(0, n);
    const rows = [];
    try {
      for (const it of todo) {
        const j = await localai.ask('You are a careful news rater. Reply in JSON only.', this.ratePrompt(businesses, [it], true), { kind: 'headline rating', owner, maxTokens: 160, timeoutMs: 120e3 });
        const row = this.rowOf(Array.isArray(j) ? j[0] : j, names, 'local');
        rows.push({ id: it.id, row });
        if (row && keep && !(this.impact[it.id] && this.impact[it.id].method === 'claude')) this.impact[it.id] = row;
      }
      if (keep && rows.some((r) => r.row)) this.write(this.impactFile, this.impact);
      return { rated: rows.filter((r) => r.row).length, rows };
    } finally {
      this.rating = false;
      if (keep) this.onUpdate();
    }
  }

  // Rates the newest headlines Claude has not seen yet, relevant ones first, in one call.
  // `items` rates another list instead (one country's headlines); those ratings are kept
  // while their ids are in `keepIds`.
  async analyze(businesses, items = null) {
    if (this.analyzing) throw new Error('An analysis is already running.');
    // A local AI rating (method "local") is not Claude's: Claude may still rate it.
    const pending = (items || this.items).filter((it) => !this.impact[it.id] || this.impact[it.id].method !== 'claude');
    // The biggest stories come first (one headline each is enough to rate the
    // story), then headlines that touch the owner's businesses, then the rest.
    const byId = new Map(pending.map((it) => [it.id, it]));
    const big = items ? [] : this.topStories().ranked.slice(0, 30)
      .filter((t) => !t.ids.some((id) => this.impact[id] && this.impact[id].method === 'claude'))
      .map((t) => byId.get(t.id)).filter(Boolean);
    const relevant = pending.filter((it) => !big.includes(it) && this.relevance(it).length);
    const rest = pending.filter((it) => !big.includes(it) && !relevant.includes(it));
    const batch = [...big, ...relevant, ...rest].slice(0, this.cfg.analyzeBatch || 40);
    if (!batch.length) return { analyzed: 0 };
    this.analyzing = true;
    this.onUpdate();
    try {
      const names = businesses.map((b) => b.name);
      const prompt = this.ratePrompt(businesses, batch);
      const result = await runOnce(prompt, { model: this.cfg.model });
      const reply = String(result.result || '');
      const a = reply.indexOf('[');
      const b = reply.lastIndexOf(']');
      if (a < 0 || b <= a) throw new Error('Claude did not reply with a list.');
      const rows = JSON.parse(reply.slice(a, b + 1));
      let count = 0;
      for (const row of rows) {
        const it = batch[Number(row.i) - 1];
        const r = it ? this.rowOf(row, names, 'claude') : null;
        if (!r) continue;
        this.impact[it.id] = r;
        count++;
      }
      const keep = new Set([...this.items.map((it) => it.id), ...(this.keepIds || [])]);
      for (const id of Object.keys(this.impact)) if (!keep.has(id)) delete this.impact[id];
      this.write(this.impactFile, this.impact);
      return { analyzed: count, cost: result.total_cost_usd };
    } finally {
      this.analyzing = false;
      this.onUpdate();
    }
  }
}

module.exports = { News, parseFeed };
