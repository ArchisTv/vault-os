'use strict';
// Vault OS — local server for the desktop system.
// Serves the interface, watches the vault, collects news and open data (world,
// Latvia), runs agents and the two conversations with Claude (terminal and
// advisor). Listens on 127.0.0.1 only; no outside dependencies.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { buildModel } = require('./lib/vault');
const { News } = require('./lib/news');
const { Chat } = require('./lib/chat');
const { World } = require('./lib/world');
const { Latvia } = require('./lib/latvia');
const { Agents } = require('./lib/agents');
const { Settings } = require('./lib/settings');
const { toggleStep } = require('./lib/plans');
const context = require('./lib/context');
const { Charts } = require('./lib/charts');
const { Picks, localDate } = require('./lib/picks');
const { Trade } = require('./lib/trade');
const { Regions } = require('./lib/regions');
const { Monitor } = require('./lib/monitor');
const { PriceStore, EventStore, NewsArchive, IntradayStore, CommunityLog, Collector } = require('./lib/history');
const { Learner } = require('./lib/learn');
const { Outlook } = require('./lib/outlook');
const { Governor } = require('./lib/governor');
const { LocalAI, CODE_CTX } = require('./lib/localai');
const { Warnings } = require('./lib/warnings');
const { FraudScreen } = require('./lib/fraud');
const { Videos } = require('./lib/videos');
const { NoteSearch } = require('./lib/notesearch');
const { claudeBin } = require('./lib/claude');

const APP_DIR = __dirname;
const VAULT_DIR = path.resolve(APP_DIR, '..');
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const DATA_DIR = path.join(APP_DIR, 'data');
const CONFIG = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'config.json'), 'utf8'));
const PORT = Number(process.env.VAULT_OS_PORT || CONFIG.port || 4517);
const TOKEN = crypto.randomBytes(24).toString('hex');
// Changes on every start; an open window that sees a new one reloads itself,
// so it gets the new token and the new code.
const BOOT = crypto.randomBytes(6).toString('hex');
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

fs.mkdirSync(DATA_DIR, { recursive: true });
const LOG_FILE = path.join(DATA_DIR, 'server.log');
function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1e6) fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
    fs.appendFileSync(LOG_FILE, line);
  } catch { /* logging must never stop the server */ }
  if (process.stdout.isTTY) process.stdout.write(line);
}

// ---- live updates (Server-Sent Events) --------------------------------------
const clients = new Set();
let lastClientAt = Date.now();
function broadcast(event, data) {
  if (!clients.size) return;
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

// First, so it sees every request to the internet from here on.
const monitor = new Monitor({ dataDir: DATA_DIR, log, broadcast });

// ---- vault model and watcher ------------------------------------------------
let model = null;
function rebuild() {
  try { model = buildModel(VAULT_DIR, CONFIG); } catch (e) { log(`vault scan failed: ${e.stack || e.message}`); }
}
rebuild();

const activity = [];
let rebuildTimer = null;
try {
  fs.watch(VAULT_DIR, { recursive: true }, (evt, file) => {
    if (!file) return;
    const rel = String(file).split(path.sep).join('/');
    if (rel.split('/').some((part) => part.startsWith('.')) || !/\.md$/i.test(rel)) return;
    // Editors that save by replacing the file report "rename"; a path the last scan already had was changed, not added.
    const exists = fs.existsSync(path.join(VAULT_DIR, rel));
    const known = Boolean(model && model.paths.includes(rel));
    const kind = !exists ? 'removed' : evt === 'rename' && !known ? 'added' : 'changed';
    const last = activity[0];
    if (!(last && last.path === rel && last.kind === kind && Date.now() - last.at < 2000)) {
      const item = { path: rel, name: path.basename(rel, '.md'), kind, at: Date.now() };
      activity.unshift(item);
      activity.length = Math.min(activity.length, 60);
      broadcast('activity', item);
    }
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => { rebuild(); broadcast('vault', { at: model && model.generatedAt }); }, 350);
  });
} catch (e) {
  log(`cannot watch the vault, live updates are off: ${e.message}`);
}

// ---- news, open data, conversations, settings -------------------------------
const news = new News({ config: CONFIG, appDir: APP_DIR, dataDir: DATA_DIR, log, onUpdate: () => broadcast('news', { at: Date.now() }) });
news.keepIds = new Set();
const world = new World({ dataDir: DATA_DIR, log });
const latvia = new Latvia({ dataDir: DATA_DIR, log });
const settings = new Settings({ appDir: APP_DIR, dataDir: DATA_DIR, log });
const chat = new Chat({
  name: 'terminal',
  vaultDir: VAULT_DIR,
  stateFile: path.join(DATA_DIR, 'chat.json'),
  config: CONFIG,
  log,
  system: 'You are answering through the terminal window of Vault OS, the owner\'s desktop system for this vault. Keep replies short and plain; the window is small. Work inside this vault and follow CLAUDE.md. When you create or change notes, name them. The dashboard refreshes by itself when notes change.',
});
const advisor = new Chat({
  name: 'advisor',
  vaultDir: VAULT_DIR,
  stateFile: path.join(DATA_DIR, 'advisor.json'),
  config: { chat: { ...(CONFIG.chat || {}), model: (CONFIG.advisor && CONFIG.advisor.model) || (CONFIG.chat && CONFIG.chat.model) || '' } },
  log,
  agent: 'business-advisor',
  system: 'You are answering in the Advisor window of Vault OS. The owner may have picked a place on a map or a business; its data is at the top of their message. Reply in the language the owner writes in. Keep replies short.',
});

// ---- the share of the computer Vault OS may use (Settings), and keeping to it ------
// Lower priority, measuring the whole process tree, and holding back background work when over.
const governor = new Governor({
  monitor, settings, log,
  claudeBusy: () => { try { return chat.busy || advisor.busy || agents.busy; } catch { return false; } },
  aiActive: () => { try { return localai.active(); } catch { return false; } },
});

// ---- the local AI, scam warnings and the fraud screen ------------------------------
// The local AI (Ollama) does the light, frequent work within the same share; Claude stays for deep work.
const localai = new LocalAI({ dataDir: DATA_DIR, settings, governor, log, broadcast });
const warnings = new Warnings({ dataDir: DATA_DIR, log });
const fraud = new FraudScreen({ dataDir: DATA_DIR, log, localai, warnings });
const noteSearch = new NoteSearch({ vaultDir: VAULT_DIR });
// Headlines the screen leaves out are kept aside (news.held) with their reasons; doubtful ones are flagged.
news.screen = (items) => {
  const kept = [];
  const held = [];
  const flags = new Map();
  for (const it of items) {
    const r = fraud.screen('news', { id: it.id, title: it.title, text: it.desc, source: it.source, link: it.link });
    const flag = { verdict: r.verdict, hits: r.hits.map((x) => x.label), warned: r.warned, ai: r.ai, key: r.key };
    if (r.verdict === 'exclude') { held.push({ ...it, fraud: flag }); continue; }
    if (r.verdict !== 'ok') flags.set(it.id, flag);
    kept.push(it);
  }
  return { kept, held: held.slice(0, 200), flags };
};
news.markets.screenPosts = (symbol, msgs) => fraud.screenPosts(symbol, msgs);

// ---- market memory: saved prices and headlines, and what is learned from them ------
const MCFG = CONFIG.markets || {};
const prices = new PriceStore({ dataDir: DATA_DIR, log });
const marketEvents = new EventStore({ dataDir: DATA_DIR, log });
const archive = new NewsArchive({ dataDir: DATA_DIR, log, keepMonths: Number(MCFG.newsRetentionMonths) || 36 });
const intraday = new IntradayStore({ dataDir: DATA_DIR, log, keepDays: Number(MCFG.intradayDays) || 10, keepMonths: Number(MCFG.intradayMonths) || 24 });
const community = new CommunityLog({ dataDir: DATA_DIR });
const companies = news.markets.companies;
const collector = new Collector({ dataDir: DATA_DIR, log, companies, events: marketEvents, guess: (it) => news.guess(it) });
collector.gate = () => governor.allow('market news search');
const learner = new Learner({ dataDir: DATA_DIR, log, prices, events: marketEvents, companies, budget: () => governor.budget(), pcLoad: () => ({ ...monitor.load(), over: governor.over() }) });
collector.search = monitor.track('market news search', collector.search.bind(collector));
const outlook = new Outlook({ dataDir: DATA_DIR, log, prices, events: marketEvents, intraday, learner, companies, sentimentOf: (t) => sentimentOf(t), videoOf: (t) => videos.leanOf(t) });
// Videos from verified channels only (channels.json), summarised by the local AI.
const videos = new Videos({ appDir: APP_DIR, dataDir: DATA_DIR, log, localai, fraud, companies, headlines: () => news.items });

// Every price Vault OS reads is kept as a sample (history/intraday), not only the last one.
function samplePrices() {
  let n = 0;
  for (const [ticker, q] of Object.entries(news.markets.quotes)) {
    if (q && q.data && intraday.add(ticker, q.data.asOf || q.at, q.data.price)) n++;
  }
  for (const r of (picks.current && picks.current.ranked) || []) {
    const rec = prices.rec(r.ticker);
    const m = rec && rec.meta;
    if (m && intraday.add(r.ticker, m.asOf || rec.fetchedAt, m.price)) n++;
  }
  return n;
}

// The archive keeps the tickers each headline names (assets) and its impact.
const assetsOf = (it) => news.companies(it).map((c) => c.ticker);
const impactOf = (it) => (news.impact[it.id] || news.guess(it)).impact;
setTimeout(() => {
  try { archive.tagOld((o) => companies.detect(`archive:${o.id}`, o.title).map((c) => c.ticker)); } catch (e) { log(`history: could not tag the archive: ${e.message}`); }
  try { archive.rotate(); } catch (e) { log(`history: archive rotation failed: ${e.message}`); }
  try { intraday.compact(); } catch (e) { log(`history: compaction failed: ${e.message}`); }
}, 45e3).unref();
setInterval(() => {
  try { archive.rotate(); } catch (e) { log(`history: archive rotation failed: ${e.message}`); }
  try { intraday.compact(); } catch (e) { log(`history: compaction failed: ${e.message}`); }
}, 6 * 3600e3).unref();

// Every headline goes into the archive; every one that names an instrument into that instrument's history.
// After a refresh nearly every headline is one already put there with the same
// rating, so those are skipped (a bounded list of id|method); the rest yield to
// the server every 20 ms, because the first time an instrument's file is read.
const remembered = new Map();
async function remember() {
  archive.add(news.items, assetsOf, impactOf);
  let slice = Date.now();
  for (const it of news.items) {
    if (!it.at) continue;
    const a = news.impact[it.id] || news.guess(it);
    const key = `${it.id}|${a.method}`;
    if (remembered.has(key)) continue;
    const found = news.companies(it);
    if (found.length) {
      const ev = { id: it.id, at: it.at, title: it.title, source: it.source, link: it.link, impact: a.impact, method: a.method, why: a.why || '', origin: 'feed' };
      for (const c of found) marketEvents.add(c.ticker, ev);
    }
    remembered.set(key, true);
    if (remembered.size > 5000) remembered.delete(remembered.keys().next().value);
    if (Date.now() - slice > 20) { await new Promise((r) => setImmediate(r)); slice = Date.now(); }
  }
}

// After the headlines: prices and community sentiment for the companies they name (cached, paced).
const refreshNewsNow = monitor.track('news refresh', () => news.refresh()
  .catch((e) => log(`news refresh failed: ${e.message}`))
  .then(() => remember().catch((e) => log(`could not save headlines: ${e.message}`)))
  .then(() => news.updateMarkets())
  .then(() => { try { samplePrices(); } catch (e) { log(`could not save price samples: ${e.message}`); } })
  .catch((e) => log(`market lookup failed: ${e.message}`)));
// The timer's refresh waits while Vault OS is over its share (at most four times in a row); a button press never waits.
const refreshNews = (force = false) => (force === true || governor.allow('news refresh', { maxDefer: 4 }) ? refreshNewsNow() : Promise.resolve());
refreshNews(true);
setInterval(refreshNews, Math.max(2, CONFIG.news.refreshMinutes || 10) * 60e3).unref();
collector.start();

// ---- markets: charts of what the news names, and the day's signals --------------
const charts = new Charts({ log, prices });
const picks = new Picks({ dataDir: DATA_DIR, charts, log, onFix: (day, rows) => learner.keepDay(day, rows) });
const trade = new Trade({ dataDir: DATA_DIR, log });
const regions = new Regions({ dataDir: DATA_DIR, log });

// Instruments the news feeds named in the last 30 days (from the market memory), by ticker.
let namedCache = { key: '', value: new Map() };
function instrumentEvents() {
  const key = `${marketEvents.version}:${news.meta.updatedAt}`;
  if (namedCache.key === key) return namedCache.value;
  const byTicker = new Map();
  const cutoff = Date.now() - 30 * 864e5;
  // From each instrument's summary (history.js), so no file has to be read.
  for (const c of companies.list) {
    const feed = marketEvents.recentFeed(c.ticker, cutoff);
    if (!feed.length) continue;
    const feed3 = feed.filter(([at]) => Date.now() - at < 3 * 864e5).length;
    const [at, title] = feed[feed.length - 1];
    byTicker.set(c.ticker, { info: { name: c.name, kind: c.kind, stocktwits: c.stocktwits }, saved: marketEvents.count(c.ticker), feed30: feed.length, feed3, last: { at, title } });
  }
  namedCache = { key, value: byTicker };
  return byTicker;
}

function instrumentInfo(ticker) {
  const c = companies.byTicker.get(ticker);
  return c ? { name: c.name, kind: c.kind || 'stock', stocktwits: c.stocktwits } : { name: ticker, kind: 'stock', stocktwits: null };
}

function sentimentOf(ticker) {
  const info = instrumentInfo(ticker);
  const s = info.stocktwits && news.markets.sentiment[info.stocktwits];
  return s && s.data ? s.data : null;
}

// What the daily signals look at: every instrument Vault OS knows. Those the feeds
// named lately come first, then the watchlist: the first 50 get their community
// mood looked up (StockTwits answers only so many requests an hour).
function signalUniverse() {
  const named = instrumentEvents();
  return companies.list
    // events: the recent headlines (the signals read the last week), taken when the signals reach the instrument.
    .map((c) => ({ ticker: c.ticker, name: c.name, kind: c.kind, stocktwits: c.stocktwits, get events() { return marketEvents.recent(c.ticker); }, named: named.has(c.ticker), watch: c.watch, maxAgeMin: 60 }))
    .sort((a, b) => (b.named - a.named) || (b.watch - a.watch));
}

const updatePicksNow = monitor.track('market signals', async () => {
  const universe = signalUniverse();
  try { await news.markets.update(universe.map((u) => ({ ticker: u.ticker, stocktwits: u.stocktwits }))); } catch (e) { log(`market lookups failed: ${e.message}`); }
  try { community.snapshot(localDate(), news.markets.sentiment); } catch { /* next time */ }
  await picks.update(universe, sentimentOf, (t, kind) => learner.predict(t, kind)).catch((e) => log(`market signals failed: ${e.message}`));
  try { samplePrices(); } catch (e) { log(`could not save price samples: ${e.message}`); }
  await updateOutlook();
  broadcast('markets', { at: Date.now() });
});
const updatePicks = (force = false) => (force === true || governor.allow('market signals', { maxDefer: 3 }) ? updatePicksNow() : Promise.resolve());
setTimeout(updatePicks, 90e3).unref();
setInterval(updatePicks, 30 * 60e3).unref();

// The outlook for every instrument, from saved data only; logged once a day after
// 07:00, scored when the sessions have closed, and its weights fitted again daily.
const updateOutlook = monitor.track('outlook', async () => {
  await outlook.computeAll(companies.list.map((c) => ({ ticker: c.ticker, kind: c.kind, name: c.name })));
  try { outlook.score(); } catch (e) { log(`outlook: scoring failed: ${e.message}`); }
  const day = localDate();
  if (!outlook.model || outlook.model.day !== day) {
    try { await outlook.refit(); await outlook.computeAll(companies.list.map((c) => ({ ticker: c.ticker, kind: c.kind, name: c.name }))); } catch (e) { log(`outlook: fitting failed: ${e.stack || e.message}`); }
  }
  if (new Date().getHours() >= 7 && !outlook.loggedDay(day)) outlook.logDay(day);
});

// The Markets window's list: every instrument the feeds named, newest first.
function marketsView() {
  const ranked = new Map(((picks.current && picks.current.ranked) || []).map((r) => [r.ticker, r]));
  const named = instrumentEvents();
  const quotes = news.markets.view([...named].map(([ticker, v]) => ({ ticker, stocktwits: v.info.stocktwits })));
  const instruments = [...named].map(([ticker, v]) => {
    const r = ranked.get(ticker);
    return {
      ticker,
      name: v.info.name,
      kind: v.info.kind,
      mentions: v.feed30,
      recent: v.feed3,
      saved: v.saved,
      lastAt: v.last.at,
      lastTitle: v.last.title,
      quote: (quotes[ticker] || {}).quote || null,
      lean: r ? r.lean : null,
      score: r ? r.score : null,
      p: r ? r.p : null,
    };
  }).sort((a, b) => b.lastAt - a.lastAt);
  return { picks: picks.view(), instruments, learning: learner.view(), outlook: outlook.view(), memory: memoryView() };
}

let memoryCache = { at: 0, v: null };
function memoryView() {
  if (memoryCache.v && Date.now() - memoryCache.at < 60e3) return memoryCache.v;
  const v = { prices: prices.stats(), samples: intraday.stats(), events: marketEvents.stats(), collector: collector.view(), archive: archive.stats(), community: community.stats(), outlooks: { rows: outlook.stats().rows, since: outlook.stats().since } };
  memoryCache = { at: Date.now(), v };
  return v;
}

// What the server holds in memory, largest first. Counts are exact; sizes are rough
// estimates (a typical size per item), to show which part is big, not to the megabyte.
function memoryHolders() {
  const held = marketEvents.held();
  const saved = marketEvents.stats();
  let bars = 0;
  for (const c of prices.cache.values()) bars += c.rec && c.rec.bars ? c.rec.bars.length : 0;
  return [
    { size: held.events * 300, text: `${held.events.toLocaleString('en-GB')} saved headlines of ${held.symbols} instruments (of ${saved.events.toLocaleString('en-GB')} headlines of ${saved.symbols} on disk)`, action: `Only the ${marketEvents.inMemory} most recently used instruments are kept whole in memory; the rest are read from disk when a chart or the daily fitting needs them. The cap is 5,000 per instrument.` },
    { size: held.recent * 300, text: `${held.recent.toLocaleString('en-GB')} recent headlines (the last two weeks) of ${held.recentSymbols} instruments, for the signals and the outlook` },
    { size: bars * 60, text: `${bars.toLocaleString('en-GB')} days of prices of ${prices.cache.size} instruments` },
    { size: news.items.length * 600, text: `${news.items.length.toLocaleString('en-GB')} current headlines` },
    { size: outlook.rows().length * 120, text: `${outlook.rows().length.toLocaleString('en-GB')} logged outlooks` },
    { size: monitor.minutes.length * 150 + monitor.hours.length * 150, text: `the monitor's ${monitor.minutes.length + monitor.hours.length} minute and hour records` },
  ].filter((x) => x.size).sort((a, b) => b.size - a.size).map((x) => ({ ...x, approxMB: Math.round(x.size / 1048576) }));
}

// The learner: every morning before the day's picks are fixed (06:30), the first
// time, and again when the saved headlines have grown by a fifth since it last ran.
function learnerDue() {
  const m = learner.model;
  if (!m) return true;
  const now = new Date();
  if (m.day !== localDate() && (now.getHours() > 6 || (now.getHours() === 6 && now.getMinutes() >= 30))) return true;
  const ev = marketEvents.stats().events;
  return Date.now() - m.at > 6 * 3600e3 && m.events && ev > m.events * 1.2;
}
function checkLearner() {
  const job = agents.jobs.find((j) => j.id === 'learner');
  if (!job || job.state === 'running' || learner.running) return;
  if (learnerDue()) { try { agents.run('learner', '__scheduled'); } catch (e) { log(`learner: ${e.message}`); } }
}
setTimeout(() => { checkLearner(); setInterval(checkLearner, 5 * 60e3).unref(); }, 3 * 60e3).unref();

// Open data: download on first start, then weekly (each module checks its own age).
monitor.track('world data', () => world.refresh())().then(() => broadcast('world', { at: Date.now() }), () => broadcast('world', { at: Date.now() }));
monitor.track('Latvia statistics', () => latvia.refresh())().then(() => broadcast('latvia', { at: Date.now() }), () => broadcast('latvia', { at: Date.now() }));

// ---- the local AI's work: scam warnings, trusted videos, local headline ratings ------------
const businessesNow = () => (model && model.businesses) || [];

// Official scam warnings: soon after the start, then every 6 hours (no Claude, no local AI).
const refreshWarnings = monitor.track('scam warnings', () => warnings.refresh().then(() => { broadcast('news', { at: Date.now() }); return `${warnings.items.length} warnings from ${warnings.view().sources.filter((s) => s.ok).length} sources.`; }));
setTimeout(() => refreshWarnings().catch((e) => log(`warnings: ${e.message}`)), 60e3).unref();
setInterval(() => { if (governor.allow('scam warnings', { maxDefer: 4 })) refreshWarnings().catch((e) => log(`warnings: ${e.message}`)); }, 6 * 3600e3).unref();

// Trusted videos: new ones from the channels' feeds every 6 hours; transcripts and summaries follow, paced.
const refreshVideos = monitor.track('trusted videos', (line = () => {}) => videos.refresh({ line }).then((r) => { broadcast('videos', { at: Date.now() }); return r; }));
setTimeout(() => { if (governor.allow('trusted videos')) refreshVideos().catch((e) => log(`videos: ${e.message}`)); }, 4 * 60e3).unref();
setInterval(() => { if (governor.allow('trusted videos', { maxDefer: 4 })) refreshVideos().catch((e) => log(`videos: ${e.message}`)); }, 6 * 3600e3).unref();

// Local headline ratings run by themselves only once the comparison has shown the local
// model agrees with Claude often enough (at least 70% on the impact, over 20 or more headlines).
const LOCAL_RATING_BAR = 0.7;
const localRatingEarned = () => { const c = localai.comparison; return Boolean(c && c.n >= 20 && c.impact >= LOCAL_RATING_BAR); };
setInterval(() => {
  if (!localai.enabled || !localai.hasModel() || !localRatingEarned() || news.rating) return;
  if (governor.allow('local headline rating')) news.rateLocal(businessesNow(), localai, { n: 6 }).catch((e) => log(`local rating: ${e.message}`));
}, 30 * 60e3).unref();

// Local against Claude: the local AI rates headlines Claude has already rated (without
// keeping its answers), and the two are compared field by field.
async function compareRatings({ line = () => {}, n = 30 } = {}) {
  const sample = news.items.filter((it) => news.impact[it.id] && news.impact[it.id].method === 'claude').slice(0, n);
  if (sample.length < 5) throw new Error('Fewer than 5 headlines are rated by Claude, so there is nothing to compare with. Press "Rate with Claude" in News first.');
  line(`rating ${sample.length} headlines Claude has rated`);
  const t0 = Date.now();
  const out = await news.rateLocal(businessesNow(), localai, { items: sample, keep: false, owner: true });
  const ms = Date.now() - t0;
  let valid = 0; let impact = 0; let keyword = 0; let scaleN = 0; let scale = 0; let biz = 0;
  const misses = [];
  for (const { id, row } of out.rows) {
    const c = news.impact[id];
    const it = sample.find((x) => x.id === id);
    if (news.guess(it).impact === c.impact) keyword++;
    if (!row) continue;
    valid++;
    if (row.impact === c.impact) impact++; else if (misses.length < 6) misses.push({ title: it.title, claude: c.impact, local: row.impact, why: row.why });
    if (row.scale && c.scale) { scaleN++; if (row.scale === c.scale) scale++; }
    const a = new Set(c.businesses.map((b) => b.name));
    const b = new Set(row.businesses.map((x) => x.name));
    if (a.size === b.size && [...a].every((x) => b.has(x))) biz++;
  }
  const r2 = (x) => Math.round(x * 100) / 100;
  localai.comparison = {
    at: Date.now(), n: sample.length, valid, model: localai.view().model, claudeModel: CONFIG.news.model,
    impact: valid ? r2(impact / sample.length) : 0, impactOfValid: valid ? r2(impact / valid) : 0, keyword: r2(keyword / sample.length),
    scale: scaleN ? r2(scale / scaleN) : null, businesses: valid ? r2(biz / valid) : null,
    secondsEach: Math.round(ms / sample.length), misses,
    verdict: valid && impact / sample.length >= LOCAL_RATING_BAR ? 'comparable: local ratings now fill in headlines Claude has not rated' : 'not comparable yet: Claude keeps rating; local ratings run only when you ask',
  };
  localai.save();
  broadcast('localai', { at: Date.now() });
  const c = localai.comparison;
  return `Impact agreed on ${Math.round(c.impact * 100)}% of ${c.n} (keyword guess: ${Math.round(c.keyword * 100)}%); scale ${c.scale === null ? '—' : `${Math.round(c.scale * 100)}%`}; same businesses ${c.businesses === null ? '—' : `${Math.round(c.businesses * 100)}%`}; ${c.secondsEach} s a headline. ${c.verdict}.`;
}

// Local Claude: Claude Code on the local model, in its own console window. The settings that
// point it at Ollama are given only to that process (its environment); it uses its own config
// folder (data/local-claude), so the owner's normal Claude Code sign-in, settings and sessions
// are untouched. --bare: no sign-in or keychain is read, no hooks, plugins or auto-memory.
async function openLocalClaude() {
  if (process.platform !== 'win32') throw new Error('Local Claude opens a Windows console window, so it is only set up for Windows.');
  if (!localai.enabled) throw new Error('The local AI is switched off in Settings.');
  await localai.ensureServer();
  if (!localai.hasModel()) throw new Error(`The model ${localai.view().model} is not downloaded yet.`);
  await localai.ensureCapped();
  // The hard limit: loading the model must not take Vault OS over its share of memory.
  const u = governor.usage();
  const total = os.totalmem() / 1048576;
  const loadedMB = localai.loaded ? localai.loaded.mb : 0;
  if (((u.ramMB - loadedMB + 4000) / total) * 100 > u.budget) throw new Error(`Vault OS uses ${Math.round(u.ramPct)}% of memory now; with the model (about 4 GB) it would go over its ${u.budget}% share. Close something in Vault OS and try again.`);
  const bin = claudeBin();
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const cfgDir = path.join(DATA_DIR, 'local-claude');
  fs.mkdirSync(cfgDir, { recursive: true });
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE)/.test(k)) delete env[k];
  Object.assign(env, {
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434',
    ANTHROPIC_API_KEY: 'ollama', // Ollama ignores it; --bare reads only this, never the owner's sign-in
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'vault-code', ANTHROPIC_DEFAULT_SONNET_MODEL: 'vault-code', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'vault-code',
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(CODE_CTX),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CONFIG_DIR: cfgDir,
    VAULT_OS_CLAUDE_BIN: bin,
    VAULT_OS_LOCAL_MODEL: 'vault-code',
    VAULT_OS_LOCAL_INFO: `${localai.view().model}, ${localai.threads()} processor threads, no graphics card, ${CODE_CTX / 1024}k context`,
  });
  const child = spawn(ps, ['-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(APP_DIR, 'local-claude.ps1')], { cwd: VAULT_DIR, env, detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', (e) => log(`local Claude: could not start: ${e.message}`));
  child.unref();
  localai.lastUsed = Date.now();
  localai.holders.add(child.pid); // the Ollama server Vault OS started stays up while this window is open
  log(`local Claude: opened (pid ${child.pid})`);
  return { ok: true, pid: child.pid };
}

// ---- agents -------------------------------------------------------------------
const agents = new Agents({
  vaultDir: VAULT_DIR,
  dataDir: DATA_DIR,
  log,
  broadcast,
  gate: (job) => governor.allow(`scheduled: ${job.name}`),
  jobs: [
    {
      id: 'news', name: 'News collector', role: 'Updates',
      does: `Reads ${news.feeds.length} news feeds from Latvia and the world, and the prices of companies named in them. Runs by itself every ${CONFIG.news.refreshMinutes || 10} minutes.`,
      canSchedule: false,
      since: () => news.meta.updatedAt,
      run: async ({ line }) => { await refreshNews(true); line(`${news.items.length} headlines`); return `${news.items.length} headlines from ${news.feeds.length} feeds.`; },
    },
    {
      id: 'market-signals', name: 'Market signals', role: 'Updates',
      does: 'Ranks the shares, funds, currencies, crypto and commodities the news names by their signals — news, community, trend, money flow, momentum — and fixes the day’s top 5 long and short at 07:00. Runs by itself every 30 minutes. Signals, not advice.',
      canSchedule: false,
      since: () => picks.current && picks.current.at,
      run: async ({ line }) => { await updatePicks(true); const n = (picks.current && picks.current.ranked.length) || 0; line(`${n} instruments`); return `${n} instruments ranked.`; },
    },
    {
      id: 'market-memory', name: 'Market memory', role: 'Updates',
      does: 'Keeps every instrument’s price history (ten years, topped up every day) and every price sample it reads during the day, and saves every headline that names one, for good: from the news feeds, from each instrument’s own Google News search once a day, and — once, month by month — the last twelve months. Old samples are compacted into one row a day and old news months are packed, so the data stays small. Runs by itself all day. Run fetches every price history now and logs the outlook.',
      canSchedule: false,
      since: () => collector.state.lastAt,
      run: async ({ line }) => {
        let ok = 0;
        for (const [i, c] of companies.list.entries()) {
          try { await prices.daily(c.ticker, 60); ok++; } catch { /* next time */ }
          if (i % 30 === 29) line(`prices: ${i + 1} of ${companies.list.length}`);
        }
        marketEvents.flush();
        intraday.flush();
        await updateOutlook();
        const st = marketEvents.stats();
        const cv = collector.view();
        return `${ok} price histories; ${outlook.current.size} outlooks; ${st.events.toLocaleString('en-GB')} headlines saved for ${st.symbols} instruments; last twelve months ${Math.round((cv.done / cv.total) * 100)}% filled in.`;
      },
    },
    {
      id: 'learner', name: 'Learner', role: 'Thinks',
      does: 'Learns from the saved prices and headlines which signals came before rises and falls, tests itself on each of the last three years, and makes the predictions for the next five sessions — in worker threads, using at most your share of the processor (Settings), waiting while the computer is busy. No Claude needed. Runs every morning at 06:30.',
      canSchedule: false,
      since: () => learner.model && learner.model.at,
      run: async ({ input, line }) => {
        const started = Date.now();
        const end = monitor.begin('learning');
        try {
          const text = await learner.run({ line, manual: input !== '__scheduled' });
          learner.lastRun = { ...(learner.lastRun || {}), peakCpu: monitor.peakSince(started) };
          broadcast('markets', { at: Date.now() });
          end();
          return text;
        } catch (e) { end(e); throw e; }
      },
    },
    {
      id: 'world-data', name: 'World data', role: 'Updates',
      does: 'Downloads country indicators from the World Bank (income, jobs, production, farming, imports and exports) and the share of workers in each profession from ILOSTAT.',
      schedule: { enabled: true, everyHours: 168 },
      since: () => world.data && world.data.updatedAt,
      run: async ({ line }) => { await world.refresh({ force: true }); broadcast('world', { at: Date.now() }); line(`${Object.keys(world.data.countries).length} countries`); return `${Object.keys(world.data.countries).length} countries updated.`; },
    },
    {
      id: 'latvia-data', name: 'Latvia statistics', role: 'Updates',
      does: 'Downloads municipality statistics from data.stat.gov.lv: residents, households, wages, jobs and businesses by activity.',
      schedule: { enabled: true, everyHours: 168 },
      since: () => latvia.data && latvia.data.updatedAt,
      run: async ({ line }) => { await latvia.refresh({ force: true }); broadcast('latvia', { at: Date.now() }); line(`${latvia.data.units.length} local governments`); return `${latvia.data.units.length} local governments updated.`; },
    },
    {
      id: 'warnings', name: 'Scam warnings', role: 'Updates',
      does: 'Reads confirmed scam warnings from official sources: Latvijas Banka (unlicensed providers), ESMA, Europol, Valsts policija, PTAC and CERT.LV. Shown in News and the Overview, flagged when they touch your businesses, places or markets. Runs by itself every 6 hours. No Claude.',
      canSchedule: false,
      since: () => warnings.updatedAt,
      run: async ({ line }) => { const r = await refreshWarnings(); line(r); return r; },
    },
    {
      id: 'videos', name: 'Trusted videos', role: 'Updates',
      does: 'Collects new videos from verified channels only (each with its evidence and trust score), their transcripts where YouTube allows, and summaries with key claims by the local AI. Runs by itself every 6 hours. No Claude.',
      canSchedule: false,
      since: () => videos.lastRun && videos.lastRun.at,
      run: async ({ line }) => refreshVideos(line),
    },
    {
      id: 'local-compare', name: 'Local AI against Claude', role: 'Thinks',
      does: 'The local AI rates up to 30 headlines Claude has already rated, and the two are compared: impact, scale and businesses. If they agree often enough (70% on the impact), the local AI rates new headlines by itself, saving Claude runs. Uses the local AI only.',
      canSchedule: false,
      since: () => localai.comparison && localai.comparison.at,
      run: async ({ line }) => compareRatings({ line }),
    },
    {
      id: 'rate-news', name: 'News rater', role: 'Thinks', usesClaude: true,
      does: 'Claude rates the newest unrated headlines: social impact, how far it reaches, who is affected, and which of your businesses it touches. Up to 40 per run.',
      schedule: { enabled: false, everyHours: 3 },
      run: async ({ line }) => { const out = await news.analyze(businessesNow()); line(`rated ${out.analyzed}`); return out.analyzed ? `Rated ${out.analyzed} headlines.` : 'Every headline is already rated.'; },
    },
    {
      id: 'researcher', name: 'Researcher', role: 'Updates knowledge', agent: 'vault-researcher',
      does: 'Researches an open question or out-of-date fact on the web and updates the notes, with sources.',
      input: 'What to research (leave empty and it picks the most useful open question)',
      schedule: { enabled: false, everyHours: 24 },
      prompt: (input) => (input
        ? `Research this for the owner and update the vault through the loop in CLAUDE.md §5: ${input}\nFinish with a report of at most five lines: what you found, which notes changed, what is still unknown.`
        : 'Pick the single most useful open question from Home (Now → Open loops) or the business notes that public sources can answer. Research it through the loop in CLAUDE.md §5 and update the notes. Finish with a report of at most five lines: the question, what you found, which notes changed, what is still unknown.'),
    },
    {
      id: 'idea', name: 'Idea explorer', role: 'Thinks', agent: 'idea-explorer',
      does: 'Researches an idea of yours: what it is, who pays, the market and competitors in Latvia, what it costs to start, the skills and rules, the risks — and explains it in a presentation.',
      input: 'Describe your idea in a sentence or two',
      schedule: { enabled: false, everyHours: 24 },
      canSchedule: false,
      prompt: (input) => (input
        ? `The owner has this idea: ${input}\nResearch it and explain it as your instructions say. Finish with your short report.`
        : 'The owner pressed Explore without describing an idea. Pick the business idea in the vault that has the most open questions and deepen it as your instructions say. Finish with your short report.'),
    },
    {
      id: 'librarian', name: 'Librarian', role: 'Updates knowledge', agent: 'vault-librarian',
      does: 'Finds the most useful books for one skill, role or topic your businesses need and adds them to the library, with what each teaches and how it applies.',
      input: 'Topic (leave empty and it picks the one with the fewest books)',
      // Off until the owner switches it on: a Claude agent costs the owner's plan (README rules).
      schedule: { enabled: false, everyHours: 24 },
      prompt: (input) => (input
        ? `Add the most useful books on this topic to the library, as your instructions say: ${input}\nFinish with your short report.`
        : 'Pick the topic as your instructions say and add its most useful books to the library. Finish with your short report.'),
    },
    {
      id: 'improver', name: 'Vault improver', role: 'Improves', agent: 'vault-improver',
      does: 'Runs the health check from CLAUDE.md §11, fixes broken links and missing connections, and fills in the two most useful stub notes.',
      schedule: { enabled: false, everyHours: 24 },
      prompt: () => 'Run the health check from CLAUDE.md §11. Fix the mechanical problems (items 1–5). Then expand the two stub notes that matter most to the businesses, through the loop in §5. Finish with a report of at most five lines.',
    },
  ],
});

// ---- world mood: which countries the headlines talk about, and how ----------------
let moodCache = { key: '', value: {} };
function worldMood() {
  const key = `${news.meta.updatedAt}:${Object.keys(news.impact).length}:${world.aliases.length}`;
  if (moodCache.key === key) return moodCache.value;
  const score = { positive: 1, neutral: 0, negative: -1 };
  const mood = {};
  for (const it of news.view().items) {
    for (const id of world.countriesIn(`${it.title} ${it.desc || ''}`)) {
      const m = mood[id] || (mood[id] = { n: 0, positive: 0, neutral: 0, negative: 0, sum: 0 });
      m.n++;
      m[it.analysis.impact]++;
      m.sum += score[it.analysis.impact] || 0;
    }
  }
  for (const m of Object.values(mood)) m.score = Math.round((m.sum / m.n) * 100) / 100;
  moodCache = { key, value: mood };
  return mood;
}

async function countryView(id) {
  const name = world.name(id);
  let items;
  if (id === 'LVA') {
    const local = new Set(['lsm', 'lsm-en', 'delfi', 'db']);
    items = news.view().items.filter((it) => local.has(it.feed)).slice(0, 30);
  } else {
    const entry = await world.countryNews(id);
    items = entry.items.map((it) => ({ ...it, sectionLabel: name }));
    for (const it of items) news.keepIds.add(it.id);
    // Bounded: the ratings of the last ~2,000 country headlines are kept, not every one ever opened.
    if (news.keepIds.size > 4000) news.keepIds = new Set([...news.keepIds].slice(-2000));
    items = items.map((it) => ({ ...it, analysis: news.impact[it.id] || news.guess(it), relevance: news.relevance(it) }));
  }
  return { id, name, data: world.data ? world.data.countries[id] || null : null, mood: worldMood()[id] || null, items };
}

// ---- scam warnings: which touch the owner's businesses, places or markets ----------------
const MARKET_WORDS = /(invest|ieguld|crypto|kripto|trading|tirdzniec|broker|brokeri|forex|shares|akcij|bitcoin|fund|fond)/i;
function touchesOwner(text) {
  const out = [];
  for (const r of news.relevance({ title: text, desc: '' })) out.push(r.label);
  const places = new Set();
  for (const p of (model && model.plans) || []) if (p.place) places.add(p.place);
  for (const b of (model && model.businesses) || []) if (b.place) places.add(b.place);
  for (const pl of places) if (pl.length >= 4 && text.toLowerCase().includes(pl.toLowerCase().replace(/ novads$/, ''))) out.push(pl);
  const named = companies.detect(`warn:${crypto.createHash('sha1').update(text).digest('hex').slice(0, 12)}`, text).map((c) => c.name);
  out.push(...named);
  if (!named.length && MARKET_WORDS.test(text)) out.push('your markets (investing)');
  return [...new Set(out)].slice(0, 4);
}
let warnCache = { key: '', v: null };
function warningsView() {
  const key = `${warnings.updatedAt}:${model && model.generatedAt}`;
  if (warnCache.key !== key) warnCache = { key, v: warnings.view(touchesOwner) };
  return { ...warnCache.v, refreshing: warnings.refreshing };
}

// ---- the Overview: what matters today, in one answer ----------------------------------

const plainLine = (s) => String(s || '').split('\n').map((l) => l.replace(/[*#>`_]+/g, '').replace(/^\s*[-\d.)]+\s*/, '').trim()).find((l) => l.length > 2) || '';

// The first sentence of a long open loop as its headline; the rest is folded in the window.
function splitLoop(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  const m = /^(.{20,220}?[.!?])(?=\s|$)/.exec(t);
  if (m) return { head: m[1], rest: t.slice(m[1].length).trim() };
  if (t.length <= 220) return { head: t, rest: '' };
  const cut = t.slice(0, 200).replace(/\s+\S*$/, '');
  return { head: `${cut}…`, rest: t.slice(cut.length).trim() };
}

const pickH = (x) => (x ? { p: x.p, dir: x.dir, conf: x.conf, reason: x.reasons[0] ? x.reasons[0].text : null } : null);
const costSum = (steps) => steps.reduce((t, s) => ({ low: t.low + (s.cost ? s.cost.low : 0), high: t.high + (s.cost ? s.cost.high : 0) }), { low: 0, high: 0 });

// What the owner acts on today: the focus and open loops from Home, the plans'
// next steps, the markets (biggest moves, the outlook and how it has done), the
// biggest stories, the agents, and what Vault OS uses of the computer.
function todayView() {
  const m = model;
  const pv = picks.view();
  const lv = learner.view();
  const ov = outlook.view();
  const order = { 'in-progress': 0, agreed: 1, proposed: 2 };
  const plans = (m ? m.plans : []).filter((p) => !['done', 'dropped'].includes(p.status))
    .sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9))
    .map((p) => ({
      name: p.name, path: p.path, status: p.status, business: p.business, place: p.place, goal: p.goal,
      done: p.progress.done, total: p.progress.total,
      spent: costSum(p.steps.filter((s) => s.done)), cost: costSum(p.steps), unknownCosts: p.steps.filter((s) => !s.cost).length,
      next: p.steps.filter((s) => !s.done).slice(0, 3).map((s) => ({ n: s.n, step: s.step, who: s.who, where: s.where, cost: s.costText || '', time: s.time })),
    }));
  const noPlan = (m ? m.businesses : []).filter((b) => !plans.some((p) => p.business.includes(b.name)))
    .map((b) => ({ name: b.name, status: b.status, known: b.progress.known, total: b.items.length, questions: b.questions.filter((q) => q.state !== 'answered').length }));
  const ranked = (picks.current && picks.current.ranked) || [];
  const withOutlook = (r) => { const o = outlook.one(r.ticker); return { ticker: r.ticker, name: r.name, kind: r.kind, price: o ? o.price : r.price, currency: r.currency || (o && o.currency) || '', change1d: r.change1d, h1: o ? pickH(o.horizons[1]) : null, h5: o ? pickH(o.horizons[5]) : null }; };
  const moves = ranked.filter((r) => Number.isFinite(r.change1d)).sort((a, b) => Math.abs(b.change1d) - Math.abs(a.change1d)).slice(0, 6).map(withOutlook);
  const L = ov.record.live;
  const bt = (hz) => { const w = ov.weights[hz]; return w && w.backtest ? { acc: w.backtest.acc, calls: w.backtest.calls, n: w.backtest.n } : null; };
  const top = news.topStories().top.slice(0, 5).map((t) => ({ id: t.id, title: t.title, link: t.link, at: t.at, n: t.n, impact: t.impact, scale: t.scale, sources: t.sources.slice(0, 3), for: news.relevance({ title: t.title, desc: '' }).map((x) => x.label) }));
  const agentsNow = agents.view().map((a) => ({
    id: a.id, name: a.name, role: a.role, claude: a.claude, state: a.state, at: a.lastRun, ok: !a.lastError,
    text: plainLine(a.lastError || a.lastResult).slice(0, 160), scheduled: Boolean(a.schedule && a.schedule.enabled && a.canSchedule), everyHours: a.schedule ? a.schedule.everyHours : null,
    nextAt: a.nextAt, waiting: a.waiting, ms: a.durationMs,
  })).sort((x, y) => ((y.state === 'running') - (x.state === 'running')) || ((x.ok) - (y.ok)) || ((y.at || 0) - (x.at || 0)));
  const u = governor.usage();
  const hourAgo = Date.now() - 3600e3;
  const recent = monitor.minutes.filter((x) => x.at >= hourAgo);
  const heavy = monitor.cpuBy().today.rows.filter((r) => !/^other server work/.test(r.name)).slice(0, 3);
  return {
    at: Date.now(),
    day: localDate(),
    now: {
      focus: m ? m.focus : '',
      loops: m ? m.openLoops.map(splitLoop) : [],
    },
    plans,
    noPlan,
    markets: {
      updatedAt: pv.updatedAt,
      outlookAt: ov.at,
      moves,
      up: ov.up.slice(0, 4).map((o) => ({ ...o, h1: pickH(o.h1), h5: pickH(o.h5) })),
      down: ov.down.slice(0, 4).map((o) => ({ ...o, h1: pickH(o.h1), h5: pickH(o.h5) })),
      counts: ov.counts,
      instruments: ov.instruments,
      record: {
        1: { calls: L[1].calls, hits: L[1].hits, acc: L[1].acc, judged: L[1].judged, made: L[1].made, backtest: bt(1) },
        5: { calls: L[5].calls, hits: L[5].hits, acc: L[5].acc, judged: L[5].judged, made: L[5].made, backtest: bt(5) },
        since: ov.record.since,
      },
      learner: lv.record && lv.record.judged ? { judged: lv.record.judged, right: lv.record.right, acc: lv.record.acc } : null,
      picks: { judged: pv.hits.judged, right: pv.hits.right },
    },
    stories: top,
    // Official scam warnings, those touching the owner's businesses, places or markets first.
    warnings: (() => {
      const w = warningsView();
      const dated = w.items.filter((x) => x.kind === 'warning' || (x.at && Date.now() - x.at < 60 * 864e5));
      const list = dated.sort((a, b) => (b.touches.length > 0) - (a.touches.length > 0) || (b.at || b.seen) - (a.at || a.seen)).slice(0, 5)
        .map((x) => ({ id: x.id, title: x.title, link: x.link, at: x.at, source: x.sourceName, touches: x.touches }));
      return { list, total: w.items.length, touching: w.items.filter((x) => x.touches.length).length, updatedAt: w.updatedAt, held: news.held.length };
    })(),
    localai: (() => { const v = localai.view(); return { enabled: v.enabled, installed: v.installed, up: v.up, modelPresent: v.modelPresent, busy: v.busy, model: v.model, loaded: Boolean(v.loaded) }; })(),
    agents: agentsNow,
    system: {
      budget: u.budget,
      cpu: u.cpu, ramMB: u.ramMB, ramPct: u.ramPct, gpu: u.gpu, gpuAll: u.gpuAll, level: u.level, levels: u.levels, pcCpu: u.pcCpu,
      spark: recent.map((x) => Math.round((x.cpu + (x.kids || 0)) * 10) / 10),
      ramSpark: recent.map((x) => Math.round(((x.rss + (x.kidsMB || 0)) / (os.totalmem() / 1048576)) * 1000) / 10),
      heavy,
      findings: monitorFindings().filter((f) => f.level === 'warn').length,
      priority: governor.priority,
    },
  };
}

// ---- the Monitor: what Vault OS uses and what to improve ------------------------------

function monitorFindings() {
  const out = [];
  if (news.meta.updatedAt && Date.now() - news.meta.updatedAt > 35 * 60e3) out.push({ level: 'warn', title: 'The news has not been read for a while', text: `Last read ${Math.round((Date.now() - news.meta.updatedAt) / 60e3)} minutes ago; it should be every ${CONFIG.news.refreshMinutes || 10}.${news.meta.allFailed ? ' Every feed failed at the last try, so the computer may be offline.' : ''}`, action: 'Look in data/server.log for why.' });
  const failing = (news.meta.errors || []).map((e) => e.feed);
  if (failing.length) out.push({ level: 'info', title: `${failing.length} news feed${failing.length === 1 ? '' : 's'} failed at the last read`, text: failing.slice(0, 4).join('; '), action: 'A feed that keeps failing can be replaced in config.json.' });
  const cv = collector.view();
  if (cv.blockedUntil) out.push({ level: 'info', title: 'Google News asked us to slow down', text: `The market news search waits until ${new Date(cv.blockedUntil).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.`, action: null });
  for (const a of agents.view()) {
    if (a.claude && a.lastError && /limit|usage|quota|rate/i.test(a.lastError)) out.push({ level: 'warn', title: `${a.name} hit your Claude usage limit`, text: plainLine(a.lastError).slice(0, 160), action: a.schedule && a.schedule.enabled && a.schedule.everyHours < 24 ? `It runs every ${a.schedule.everyHours} h; once a day would leave room for your own work.` : null });
  }
  const lv = learner.view();
  const kinds = Object.entries(lv.kinds).map(([k, v]) => [k, v.folds && v.folds[v.folds.length - 1]]).filter(([, f]) => f);
  if (kinds.length && kinds.every(([, f]) => f.acc <= f.naive + 0.005)) out.push({ level: 'info', title: 'The predictions have no tested edge yet', text: 'On the last year it did not see, no model beat always guessing the more common direction.', action: 'More saved headlines (the twelve-month fill-in) may help; until then treat the predictions as weak.' });
  return out;
}

function monitorView() {
  const lv = learner.view();
  const holders = memoryHolders();
  return monitor.view({
    findings: monitorFindings(),
    memoryHolders: holders,
    view: {
      budget: governor.budget(),
      governor: governor.view(),
      holders,
      heapMB: Math.round(process.memoryUsage().heapUsed / 1048576),
      learner: { running: lv.running, progress: lv.progress, at: lv.at, workers: lv.workers, lastRun: learner.lastRun, ms: learner.model ? learner.model.ms : null },
      memory: memoryView(),
      sse: clients.size,
      localai: (() => { const v = localai.view(); return { enabled: v.enabled, installed: v.installed, version: v.version, up: v.up, model: v.model, modelPresent: v.modelPresent, loaded: v.loaded, busy: v.busy, queue: v.queue, caps: v.caps, use: v.use, stats: v.stats, lastError: v.lastError, recent: v.recent.slice(0, 6) }; })(),
    },
  });
}

// ---- http helpers -----------------------------------------------------------
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

function sendJson(res, status, data, req) {
  const body = JSON.stringify(data);
  const headers = { 'Content-Type': TYPES['.json'], 'Cache-Control': 'no-store' };
  if (req && body.length > 30000 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    res.writeHead(status, { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    res.end(zlib.gzipSync(body));
    return;
  }
  res.writeHead(status, headers);
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 65536) { reject(new Error('Message is too long.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('Body is not valid JSON.')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, urlPath) {
  let rel;
  try { rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, ''); } catch { res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Bad address'); return; }
  if (rel.includes('\0')) { res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Bad address'); return; }
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found'); return; }
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const body = rel === 'index.html'
      ? buf.toString('utf8').replace('__TOKEN__', TOKEN).replace('__THEME__', settings.values.theme)
      : buf;
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(body);
  });
}

// Streams one conversation turn back as newline-delimited JSON events.
async function converse(res, conv, message) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
  log(`${conv.name}: ${message.slice(0, 120).replace(/\s+/g, ' ')}`);
  await conv.run(message, (ev) => { if (!res.writableEnded) res.write(`${JSON.stringify(ev)}\n`); });
  res.end();
}

// ---- routes -----------------------------------------------------------------
async function handle(req, res) {
  // Only this machine's dashboard may talk to the server: right host for every
  // request (blocks DNS rebinding), right origin and token for every change.
  if (!HOSTS.has(req.headers.host)) { res.writeHead(403).end('Forbidden host'); return; }
  // Browsers say where a request comes from. Only the dashboard's own pages ("same-origin")
  // and an address opened directly ("none") may use it: another website (or another local
  // port) must not make it fetch and save things with a plain GET, such as a chart of any
  // symbol. Programs on this computer send no such header and are not affected.
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') { res.writeHead(403).end('Forbidden'); return; }
  const url = new URL(req.url, `http://${req.headers.host}`);
  const route = `${req.method} ${url.pathname}`;
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    if ((origin && !ORIGINS.has(origin)) || req.headers['x-vault-token'] !== TOKEN) { sendJson(res, 403, { error: 'Not allowed.' }); return; }
  }
  const body = req.method === 'POST' ? await readBody(req).catch(() => ({})) : {};

  switch (route) {
    case 'GET /api/ping':
      return sendJson(res, 200, { ok: true, app: 'vault-os' });
    case 'GET /api/vault':
      return sendJson(res, model ? 200 : 500, model || { error: 'The vault could not be read; see data/server.log.' }, req);
    case 'GET /api/activity':
      return sendJson(res, 200, activity);
    case 'GET /api/news':
      return sendJson(res, 200, news.view(), req);
    case 'GET /api/world':
      return sendJson(res, 200, { ...world.view(), mood: worldMood() }, req);
    case 'GET /api/world/country': {
      const id = String(url.searchParams.get('id') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
      if (!id) return sendJson(res, 400, { error: 'Pick a country first.' });
      try { return sendJson(res, 200, await countryView(id), req); } catch (e) { return sendJson(res, 502, { error: `Could not read headlines: ${e.message}` }); }
    }
    case 'GET /api/latvia':
      return sendJson(res, 200, latvia.view(), req);
    case 'GET /api/world/trade': {
      const id = String(url.searchParams.get('id') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
      if (!id) return sendJson(res, 400, { error: 'Pick a country first.' });
      try { return sendJson(res, 200, await trade.country(id), req); } catch (e) { return sendJson(res, 502, { error: `UN Comtrade did not answer: ${e.message}` }); }
    }
    case 'GET /api/regions/countries':
      try { return sendJson(res, 200, await regions.countries(), req); } catch (e) { return sendJson(res, 502, { error: `Eurostat did not answer: ${e.message}` }); }
    case 'GET /api/regions': {
      const id = String(url.searchParams.get('id') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
      if (!id) return sendJson(res, 400, { error: 'Pick a country first.' });
      try { return sendJson(res, 200, await regions.country(id), req); } catch (e) { return sendJson(res, 502, { error: `Eurostat did not answer: ${e.message}` }); }
    }
    case 'GET /api/note': {
      // The text of one note, read-only, for the presentation viewer. Only notes the vault model knows.
      const rel = String(url.searchParams.get('path') || '');
      if (!model || !model.paths.includes(rel)) return sendJson(res, 404, { error: 'There is no such note.' });
      try { return sendJson(res, 200, { path: rel, text: fs.readFileSync(path.join(VAULT_DIR, rel), 'utf8') }, req); } catch { return sendJson(res, 404, { error: 'The note could not be read.' }); }
    }
    case 'GET /api/markets':
      return sendJson(res, 200, marketsView(), req);
    case 'GET /api/markets/chart': {
      const symbol = String(url.searchParams.get('symbol') || '').toUpperCase().slice(0, 16);
      const range = ['1mo', '3mo', '6mo', '1y', '2y', '5y', '10y'].includes(url.searchParams.get('range')) ? url.searchParams.get('range') : '6mo';
      if (!symbol) return sendJson(res, 400, { error: 'Pick an instrument first.' });
      const info = instrumentInfo(symbol);
      const c = companies.byTicker.get(symbol);
      const names = c ? c.names : [info.name];
      try {
        let prediction = null;
        try { prediction = learner.predict(symbol, info.kind); } catch (e) { log(`prediction for ${symbol} failed: ${e.message}`); }
        const out = await charts.chart(symbol, {
          range, events: marketEvents.list(symbol), sentiment: sentimentOf(symbol), info,
          prediction, newsStats: learner.newsStats(symbol), tone: (title) => learner.tone(title, names),
        });
        // The outlook (direction, horizon, confidence, reasons) and the saved price samples of the last week.
        let ol = outlook.one(symbol);
        if (!ol) { try { ol = outlook.compute(symbol, info.kind, info.name); } catch { ol = null; } }
        out.outlook = ol;
        out.samples = intraday.recent(symbol, 7);
        return sendJson(res, 200, out, req);
      } catch (e) { return sendJson(res, 502, { error: `No chart for ${symbol}: ${e.message}` }); }
    }
    case 'GET /api/today':
      return sendJson(res, 200, todayView(), req);
    case 'GET /api/monitor':
      return sendJson(res, 200, monitorView(), req);
    case 'GET /api/agents':
      return sendJson(res, 200, agents.view());
    case 'GET /api/settings':
      return sendJson(res, 200, settings.view());
    case 'GET /api/chat':
      return sendJson(res, 200, chat.info());
    case 'GET /api/advisor':
      return sendJson(res, 200, advisor.info());
    case 'GET /api/localai':
      return sendJson(res, 200, { ...localai.view(), localRating: { earned: localRatingEarned(), bar: LOCAL_RATING_BAR } }, req);
    case 'GET /api/videos':
      return sendJson(res, 200, videos.view(), req);
    case 'GET /api/warnings':
      return sendJson(res, 200, warningsView(), req);
    case 'GET /api/fraud':
      return sendJson(res, 200, { ...fraud.view(), held: news.held.map((it) => ({ id: it.id, title: it.title, source: it.source, link: it.link, at: it.at, fraud: it.fraud })) }, req);
    case 'GET /api/events': {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`event: hello\ndata: ${JSON.stringify({ at: Date.now(), boot: BOOT })}\n\n`);
      clients.add(res);
      lastClientAt = Date.now();
      req.on('close', () => { clients.delete(res); lastClientAt = Date.now(); });
      return undefined;
    }

    case 'POST /api/news/refresh':
      refreshNews(true);
      return sendJson(res, 202, { ok: true });
    case 'POST /api/monitor/watch':
      // The Monitor window is open: sample the graphics card and the busiest programs too.
      monitor.watch();
      return sendJson(res, 200, { ok: true });
    case 'POST /api/monitor/client':
      monitor.clientReport(body);
      return sendJson(res, 200, { ok: true });
    case 'POST /api/news/analyze': {
      try {
        let items = null;
        if (body.country) {
          const v = await countryView(String(body.country).toUpperCase().slice(0, 3));
          items = v.id === 'LVA' ? null : v.items;
        }
        return sendJson(res, 200, await news.analyze(businessesNow(), items));
      } catch (e) {
        log(`news analysis failed: ${e.message}`);
        return sendJson(res, 500, { error: e.message });
      }
    }

    case 'POST /api/agents/run':
      try { agents.run(String(body.id || ''), String(body.input || '').slice(0, 2000)); return sendJson(res, 202, { ok: true }); } catch (e) { return sendJson(res, 409, { error: e.message }); }
    case 'POST /api/agents/stop':
      return sendJson(res, 200, { ok: agents.stop(String(body.id || '')) });
    case 'POST /api/agents/schedule':
      try { agents.setSchedule(String(body.id || ''), body); return sendJson(res, 200, agents.view()); } catch (e) { return sendJson(res, 400, { error: e.message }); }

    case 'POST /api/plans/toggle':
      try {
        toggleStep(VAULT_DIR, String(body.path || ''), Number(body.n), Boolean(body.done));
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }

    case 'POST /api/settings':
      try {
        const v = await settings.set(body);
        if ('localai' in body) { await localai.setEnabled(Boolean(body.localai)); broadcast('localai', { at: Date.now() }); }
        return sendJson(res, 200, v);
      } catch (e) { return sendJson(res, 500, { error: e.message }); }

    // ---- the local AI ----
    case 'POST /api/localai/check':
      await localai.check();
      return sendJson(res, 200, localai.view());
    case 'POST /api/localai/pull':
      if (!localai.enabled) return sendJson(res, 409, { error: 'The local AI is switched off in Settings.' });
      localai.pull().catch((e) => log(`local AI: ${e.message}`));
      return sendJson(res, 202, { ok: true });
    case 'POST /api/localai/claude':
      try { return sendJson(res, 200, await openLocalClaude()); } catch (e) { return sendJson(res, 409, { error: e.message }); }
    case 'POST /api/localai/ask': {
      // A question answered from the notes by the local AI, streamed as newline-delimited JSON.
      const question = String(body.question || '').trim().slice(0, 1000);
      if (!question) return sendJson(res, 400, { error: 'Type a question first.' });
      if (!localai.enabled) return sendJson(res, 409, { error: 'The local AI is switched off in Settings.' });
      if (localai.current && localai.current.owner) return sendJson(res, 409, { error: 'The local AI is still answering.' });
      const found = noteSearch.search(question, (model && model.paths) || [], { k: 5, maxChars: 6000 });
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
      const send = (ev) => { if (!res.writableEnded) res.write(`${JSON.stringify(ev)}\n`); };
      send({ type: 'sources', notes: found.map((f) => ({ note: f.note, path: f.path, heading: f.heading, score: f.score })) });
      if (!found.length) { send({ type: 'done', text: 'No note in the vault mentions this. Ask Claude in the terminal to research it.' }); res.end(); return undefined; }
      const history = (Array.isArray(body.history) ? body.history : []).slice(-4).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 1200) }));
      const system = [
        'You answer the owner\'s questions from the notes of their Obsidian vault, given below. You run on a small local model.',
        'Use only these notes. Name the note each point comes from, in [[double brackets]]. If the notes do not answer it, say so plainly.',
        'Reply in the language of the question (Latvian or English). Keep it short: at most 8 sentences or bullets.',
        '',
        ...found.map((f, i) => `--- Note ${i + 1}: [[${f.note}]]${f.heading ? ` — section "${f.heading}"` : ''}${f.summary ? `\nSummary: ${f.summary}` : ''}\n${f.text}`),
      ].join('\n');
      try {
        const r = await localai.chat([{ role: 'system', content: system }, ...history, { role: 'user', content: question }], { kind: 'question', owner: true, maxTokens: 500, timeoutMs: 300e3, onToken: (t) => send({ type: 'token', text: t }) });
        send({ type: 'done', tokens: r && r.tokens });
      } catch (e) { send({ type: 'error', error: e.message }); }
      res.end();
      return undefined;
    }

    // ---- videos, warnings, the fraud screen ----
    case 'POST /api/videos/channel':
      try { videos.setDecision(String(body.id || ''), body.decision === 'approved' || body.decision === 'rejected' ? body.decision : null); broadcast('videos', { at: Date.now() }); return sendJson(res, 200, videos.view()); } catch (e) { return sendJson(res, 400, { error: e.message }); }
    case 'POST /api/videos/refresh':
      refreshVideos().catch((e) => log(`videos: ${e.message}`));
      return sendJson(res, 202, { ok: true });
    case 'POST /api/videos/summarise': {
      const v = videos.videos.find((x) => x.id === String(body.id || ''));
      if (!v) return sendJson(res, 404, { error: 'No such video.' });
      try { const ok = await videos.summarise(v, { owner: true }); broadcast('videos', { at: Date.now() }); return sendJson(res, ok ? 200 : 422, ok ? { ok } : { error: (v.summary && v.summary.none) || 'The local AI gave no usable summary.' }); } catch (e) { return sendJson(res, 409, { error: e.message }); }
    }
    case 'POST /api/warnings/refresh':
      refreshWarnings().catch((e) => log(`warnings: ${e.message}`));
      return sendJson(res, 202, { ok: true });
    case 'POST /api/fraud/override':
      try {
        const key = String(body.key || '');
        fraud.setOverride(key, Boolean(body.allow));
        // A headline let through comes back at once; one taken back leaves at the next refresh.
        if (body.allow && key.startsWith('news:')) {
          const i = news.held.findIndex((it) => `news:${it.id}` === key);
          if (i >= 0) { const [it] = news.held.splice(i, 1); delete it.fraud; news.items.unshift(it); news.items.sort((a, b) => (b.at || 0) - (a.at || 0)); broadcast('news', { at: Date.now() }); }
        }
        return sendJson(res, 200, { ok: true });
      } catch (e) { return sendJson(res, 400, { error: e.message }); }
    case 'POST /api/shutdown':
      sendJson(res, 200, { ok: true });
      log('closed from the Start menu');
      // Tells the background keeper not to start it again until Vault OS is opened.
      try { fs.writeFileSync(path.join(DATA_DIR, 'stopped'), new Date().toISOString()); } catch { /* the keeper restarts it then */ }
      saveAll();
      setTimeout(() => process.exit(0), 300);
      return undefined;

    case 'POST /api/chat/new':
    case 'POST /api/advisor/new': {
      const conv = route.includes('advisor') ? advisor : chat;
      if (conv.busy) return sendJson(res, 409, { error: 'Claude is still working. Stop it first.' });
      conv.reset();
      return sendJson(res, 200, conv.info());
    }
    case 'POST /api/chat/model':
      chat.setModel(String(body.model || '').replace(/[^\w.-]/g, '').slice(0, 40));
      return sendJson(res, 200, chat.info());
    case 'POST /api/chat/stop':
      chat.stop();
      return sendJson(res, 200, { ok: true });
    case 'POST /api/advisor/stop':
      advisor.stop();
      return sendJson(res, 200, { ok: true });
    case 'POST /api/chat': {
      const message = String(body.message || '').trim();
      if (!message) return sendJson(res, 400, { error: 'Type a message first.' });
      if (chat.busy) return sendJson(res, 409, { error: 'Claude is still working on the last message.' });
      return converse(res, chat, message);
    }
    case 'POST /api/advisor': {
      const message = String(body.message || '').trim();
      if (!message) return sendJson(res, 400, { error: 'Type a message first.' });
      if (advisor.busy) return sendJson(res, 409, { error: 'The advisor is still answering.' });
      // The picked place or business goes in once per conversation, with its numbers and sources.
      const sel = body.context && typeof body.context === 'object' ? { kind: String(body.context.kind || ''), id: String(body.context.id || '') } : null;
      let full = message;
      const key = sel && sel.kind ? `${sel.kind}:${sel.id}` : '';
      if (advisor.needsContext(key)) {
        if (sel.kind === 'country') {
          try { sel.items = (await countryView(sel.id.toUpperCase())).items; } catch { sel.items = []; }
        }
        const text = context.build(sel, { world, latvia, news, model, trade, regions });
        if (text) {
          full = `[Context from Vault OS]\n${text}\n[End of context]\n\n${message}`;
          advisor.markContext(key);
        }
      }
      return converse(res, advisor, full);
    }
    default:
      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);
      return sendJson(res, 404, { error: 'Unknown address.' });
  }
}

const server = http.createServer((req, res) => {
  // How long each answer to the window takes, for the Monitor.
  const route = `${req.method} ${String(req.url || '').split('?')[0]}`;
  if (route.includes(' /api/') && route !== 'GET /api/events') {
    const t0 = performance.now();
    res.on('finish', () => monitor.route(route, performance.now() - t0, res.statusCode));
  }
  handle(req, res).catch((e) => {
    log(`request failed: ${e.stack || e.message}`);
    if (!res.headersSent) sendJson(res, 500, { error: e.message });
    else res.end();
  });
});

setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 25e3).unref();

// Unless it is set to keep running in the background, it closes itself when no
// window has been open for a while and nothing is working.
setInterval(() => {
  if (settings.values.background !== false) return;
  const idle = Date.now() - lastClientAt;
  if (!clients.size && !chat.busy && !advisor.busy && !agents.busy && !learner.running && idle > (CONFIG.idleMinutes || 20) * 60e3) {
    log('no window open for a while, shutting down');
    saveAll();
    process.exit(0);
  }
}, 60e3).unref();

// Saved headlines and the monitor's day are written every minute or ten; on the way out, now.
function saveAll() {
  try { marketEvents.flush(); } catch { /* best effort */ }
  try { intraday.flush(); } catch { /* best effort */ }
  try { outlook.saveMonths(); } catch { /* best effort */ }
  try { monitor.save(); } catch { /* best effort */ }
}
// SIGHUP: on Windows, its console window was closed. (Stop-Process ends it at once, without these.)
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(sig, () => { saveAll(); process.exit(0); });

server.on('error', (e) => {
  log(e.code === 'EADDRINUSE' ? `port ${PORT} is already in use — Vault OS may already be running` : `server error: ${e.message}`);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => log(`Vault OS running at http://127.0.0.1:${PORT}/ for ${VAULT_DIR}`));
