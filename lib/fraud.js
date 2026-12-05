'use strict';
// The fraud screen: what Vault OS leaves out, and why. Rules first (cheap, every
// item), then the local AI for the doubtful ones (when it is on and within its
// share). Applied to news headlines, video channels and videos, and StockTwits posts.
//
// What it looks for:
//   - guaranteed or very high promised returns, urgency, pump-and-dump language;
//   - promotion without disclosure (referral links and codes), gurus selling a
//     system, being moved to a private chat (Telegram, WhatsApp, Discord), clickbait;
//   - bot or troll patterns in posts (an account posting hundreds of times a day,
//     the same text from several accounts, posts that are only tickers);
//   - names and websites Latvijas Banka has warned about (warnings.js);
//   - extraordinary claims told by one source only.
// Reporting about fraud ("police warn of fake investment sites") is not fraud: a
// headline that reports or warns is kept, and only flagged when it names a provider
// under an official warning. Every exclusion is kept with its reasons (data/fraud.json,
// the newest 500); the owner can see each one and let it through.
//
// It does not prove anything. A rule match is a reason to look, not a verdict;
// the local AI's view is a small model's opinion and is labelled so.

const path = require('path');
const { readJson, writeJson } = require('./fetchutil');

const RULES = [
  { id: 'guaranteed', label: 'Guaranteed or risk-free returns', w: 2, re: /\b(guarantee[sd]?\s+(returns?|profits?|income|gains?)|risk[- ]free\s+(returns?|profits?|investment|income)|no[- ]risk\s+(profit|investment|trading)|double your (money|investment)|garantēt\w*\s+(peļņ|ienākum|atdev)|bez riska\s+(peļņ|ienākum))/i },
  { id: 'returns', label: 'Promised high returns', w: 2, re: /(\b\d{1,4}\s?%\s*(a|per|every)\s*(day|week|month)\b|\b\d{1,4}\s?%\s*(daily|weekly|monthly)\s*(returns?|profits?|gains?)|\b(10|20|50|100|1000)x\s*(returns?|gains?|potential|coin|gem)?\b(?!\s*(faster|more|cheaper|smaller|larger)))/i },
  { id: 'urgency', label: 'Urgency', w: 1, re: /(act now|last chance|only today|before it'?s too late|don'?t miss (out|this)|hurry\b|limited (spots|seats|time offer)|ends tonight|tikai šodien|pēdējā iespēja|steidzies)/i },
  { id: 'pump', label: 'Pump-and-dump language', w: 2, re: /(to the moon|🚀\s*🚀|next (bitcoin|tesla|nvidia|amazon)\b|moonshot|load(ing)? up\b|buy (now|before it)|about to (explode|skyrocket|rip)|going parabolic|squeeze is coming|easy money|free money|can'?t lose|1000% gain)/i },
  { id: 'guru', label: 'A guru selling a system', w: 2, re: /(my (secret|proven|exact) (strategy|system|method|formula)|passive income (system|secret|blueprint)|financial freedom in \d+|quit your (job|9-5)|millionaire (mentor|by \d+)|join my (course|group|vip|signals?|discord|telegram)|(vip|premium) (signals?|group|room)|trading signals? (group|service))/i },
  { id: 'private', label: 'Moves you to a private chat', w: 1, re: /(t\.me\/|\btelegram\b|whatsapp|discord\.gg|\bdm me\b|message me (on|for)|signal group|join (us|me) on (telegram|whatsapp|discord))/i },
  { id: 'promo', label: 'Promotion without a disclosure', w: 1, re: /(use my (link|code)|promo code|affiliate link|referral (link|code)|sign up (with|using|through) my|first month (is )?free|% off (your|the) first)/i, needsNoDisclosure: true },
  { id: 'clickbait', label: 'Clickbait', w: 1, re: /(you won'?t believe|\bshocking\b|this one (trick|stock|coin)|nobody is talking about|they don'?t want you to know|\bexposed!|šokējoš|neticami!)/i },
];
const REPORTING = /(warn(s|ed|ing)?\b|police|regulator|\bscam(s|mers)?\b|fraud(sters?)?\b|arrest|charged|lawsuit|sues?\b|investigat|indict|convict|sentenced|ponzi|brīdin|krāp|policij|tiesa|aizturē|apsūdz|ESMA|Europol|FTC|SEC\b|FCA\b|Latvijas Banka)/i;
const DISCLOSED = /(#ad\b|\bsponsored\b|paid (partnership|promotion)|\breklāma\b|sadarbībā ar|\bdisclosure\b|affiliate disclosure)/i;
const PRESS = /^(globe ?newswire|pr ?newswire|business ?wire|accesswire|newsfile|ein presswire|prweb|newswire)/i;

const BOUND_LOG = 500;
const BOUND_AI = 2000;

class FraudScreen {
  constructor({ dataDir, log, localai = null, warnings = null }) {
    this.log = log;
    this.localai = localai;
    this.warnings = warnings;
    this.file = path.join(dataDir, 'fraud.json');
    const saved = readJson(this.file, {}) || {};
    this.excluded = Array.isArray(saved.excluded) ? saved.excluded : []; // newest first
    this.overrides = saved.overrides && typeof saved.overrides === 'object' ? saved.overrides : {}; // key → { allow, at, title }
    this.ai = saved.ai && typeof saved.ai === 'object' ? saved.ai : {}; // id → { verdict, reason, at }
    this.counts = saved.counts || {}; // kind → { screened, excluded, caution } since the first run
    this.pendingAi = new Set();
    this.seen = new Set();
    this.saveTimer = null;
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      const ids = Object.keys(this.ai);
      if (ids.length > BOUND_AI) for (const id of ids.sort((a, b) => this.ai[a].at - this.ai[b].at).slice(0, ids.length - BOUND_AI)) delete this.ai[id];
      try { writeJson(this.file, { excluded: this.excluded.slice(0, BOUND_LOG), overrides: this.overrides, ai: this.ai, counts: this.counts }); } catch (e) { this.log(`fraud screen: could not save: ${e.message}`); }
    }, 2000);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  // Names and websites under an official warning that this text mentions.
  warned(text) {
    if (!this.warnings) return [];
    const low = String(text).toLowerCase();
    const out = [];
    for (const w of this.warnings.unlicensed()) {
      const hit = (w.names || [w.name]).filter(Boolean).find((n) => n.length >= 4 && new RegExp(`(?<![\\p{L}\\p{N}])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu').test(text))
        || (w.sites || []).find((s) => low.includes(s));
      if (hit) out.push({ name: hit, title: w.title, link: w.link, source: w.sourceName });
      if (out.length >= 3) break;
    }
    return out;
  }

  // The rules on one item. kind: news | video | channel | post.
  rules(kind, { title = '', text = '', source = '' }) {
    const hay = `${title} ${text}`;
    const hits = [];
    for (const r of RULES) {
      const m = r.re.exec(hay);
      if (!m) continue;
      if (r.needsNoDisclosure && DISCLOSED.test(hay)) continue;
      hits.push({ id: r.id, label: r.label, w: r.w, match: m[0].slice(0, 60) });
    }
    const reporting = REPORTING.test(hay);
    const warned = this.warned(hay);
    if (kind === 'news' && PRESS.test(source)) hits.push({ id: 'press', label: 'A press release: written and paid for by the company', w: 1, match: source });
    let score = hits.reduce((t, h) => t + h.w, 0);
    if (warned.length && !reporting) { hits.push({ id: 'warned', label: 'Names a provider under an official warning', w: 3, match: warned[0].name }); score += 3; }
    return { score, hits, reporting, warned };
  }

  // The verdict: 'ok', 'caution' (shown, with the reasons) or 'exclude' (left out, listed with its reasons).
  screen(kind, item) {
    const r = this.rules(kind, item);
    const c = this.counts[kind] || (this.counts[kind] = { screened: 0, excluded: 0, caution: 0 });
    // Counted once per item, not once per refresh (a bounded list of what was seen).
    const fresh = !this.seen.has(`${kind}:${item.id}`);
    if (fresh) { this.seen.add(`${kind}:${item.id}`); if (this.seen.size > 8000) this.seen.delete(this.seen.values().next().value); c.screened++; }
    let verdict = 'ok';
    // News that reports or warns about fraud is reporting, not fraud.
    // A news outlet naming a provider under a warning is reporting on it: shown with the warning, not left out.
    const promo = r.reporting && kind === 'news' ? 0 : kind === 'news' ? r.score - (r.hits.some((h) => h.id === 'warned') ? 3 : 0) : r.score;
    if (promo >= 3) verdict = 'exclude';
    else if (promo >= 2 || r.warned.length) verdict = 'caution';
    const ai = this.ai[item.id];
    if (ai && verdict === 'caution' && promo >= 2) {
      if (ai.verdict === 'scam' || ai.verdict === 'promotion') verdict = 'exclude';
    }
    if (verdict === 'caution' && promo >= 2 && !ai) this.askAi(kind, item);
    const key = `${kind}:${item.id}`;
    const allowed = this.overrides[key] && this.overrides[key].allow;
    if (verdict === 'exclude') {
      if (fresh) c.excluded++;
      this.remember(kind, item, r, ai);
    } else if (verdict === 'caution' && fresh) c.caution++;
    return { verdict: verdict === 'exclude' && allowed ? 'allowed' : verdict, score: r.score, hits: r.hits, reporting: r.reporting, warned: r.warned, ai: ai || null, key };
  }

  remember(kind, item, r, ai) {
    const key = `${kind}:${item.id}`;
    const i = this.excluded.findIndex((x) => x.key === key);
    const row = { key, kind, id: item.id, title: String(item.title || '').slice(0, 200), source: String(item.source || '').slice(0, 80), link: /^https?:\/\//i.test(item.link || '') ? item.link : null, hits: r.hits.map(({ id, label, match }) => ({ id, label, match })), warned: r.warned, ai: ai || null, at: i >= 0 ? this.excluded[i].at : Date.now(), seen: Date.now() };
    if (i >= 0) { this.excluded[i] = row; return; } // seen again: no save needed
    this.excluded.unshift(row);
    if (this.excluded.length > BOUND_LOG) this.excluded.length = BOUND_LOG;
    this.save();
  }

  // The local AI's second look at a doubtful item (in the background; used next time it is screened).
  askAi(kind, item) {
    if (!this.localai || !this.localai.enabled || this.pendingAi.has(item.id) || this.pendingAi.size > 20) return;
    this.pendingAi.add(item.id);
    const system = 'You screen text for a small-business owner. Decide if it is a scam, undisclosed paid promotion or misleading clickbait, or ordinary reporting or honest opinion. Reporting ABOUT a scam is "ok". Reply with JSON only: {"verdict":"scam"|"promotion"|"clickbait"|"ok","reason":"one short sentence"}.';
    const prompt = `Kind: ${kind}\nSource: ${item.source || 'unknown'}\nText: ${String(`${item.title || ''} ${item.text || ''}`).slice(0, 1500)}`;
    this.localai.ask(system, prompt, { kind: 'fraud screen', maxTokens: 80, timeoutMs: 120e3 })
      .then((j) => {
        if (j && ['scam', 'promotion', 'clickbait', 'ok'].includes(j.verdict)) {
          this.ai[item.id] = { verdict: j.verdict, reason: String(j.reason || '').slice(0, 200), at: Date.now(), by: 'local AI' };
          this.save();
        }
      })
      .finally(() => this.pendingAi.delete(item.id));
  }

  // The owner lets one excluded item through (or takes that back).
  setOverride(key, allow) {
    const k = String(key || '').slice(0, 120);
    if (!/^(news|video|channel|post|poster):/.test(k)) throw new Error('Unknown item.');
    if (allow) {
      const row = this.excluded.find((x) => x.key === k);
      this.overrides[k] = { allow: true, at: Date.now(), title: row ? row.title : '' };
    } else delete this.overrides[k];
    const keys = Object.keys(this.overrides);
    if (keys.length > 1000) for (const x of keys.slice(0, keys.length - 1000)) delete this.overrides[x];
    this.save();
  }

  allowed(key) { return Boolean(this.overrides[key] && this.overrides[key].allow); }

  // StockTwits: which of the newest posts count. Returns { kept, excluded: [{id, user, why, body}] }.
  screenPosts(symbol, msgs) {
    const now = Date.now();
    const texts = new Map();
    for (const m of msgs) {
      const t = String((m && m.body) || '').replace(/\$[A-Z.]+/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (t.length > 20) texts.set(t, (texts.get(t) || new Set()).add(m.user && m.user.username));
    }
    const kept = [];
    const excluded = [];
    for (const m of msgs) {
      if (!m) continue;
      const u = m.user || {};
      const body = String(m.body || '');
      const why = [];
      const joined = Date.parse(u.join_date);
      const days = Number.isFinite(joined) ? Math.max(1, (now - joined) / 864e5) : null;
      if (days && Number(u.ideas) / days > 150) why.push(`posts about ${Math.round(Number(u.ideas) / days)} times a day (bot-like)`);
      const plain = body.replace(/\$[A-Z.]+/g, '').replace(/[\s.,!?-]+/g, '');
      if (!plain) why.push('only tickers, no message');
      const cashtags = (body.match(/\$[A-Z][A-Z.]{0,9}/g) || []).length;
      if (cashtags > 6) why.push(`${cashtags} tickers in one post (spam pattern)`);
      const t = body.replace(/\$[A-Z.]+/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (t.length > 20 && texts.get(t) && texts.get(t).size > 1) why.push('the same text from several accounts');
      const r = this.rules('post', { title: body });
      // Advertising and pulling readers into private chats count on their own in posts.
      if (r.score >= 2 || r.hits.some((x) => x.id === 'promo' || x.id === 'private')) why.push(...r.hits.map((x) => x.label.toLowerCase()));
      if (r.warned.length) why.push(`names ${r.warned[0].name}, under an official warning`);
      if (why.length && !this.allowed(`poster:${u.username}`)) excluded.push({ id: m.id, user: String(u.username || '').slice(0, 40), why: [...new Set(why)].slice(0, 3), body: body.replace(/\s+/g, ' ').slice(0, 140) });
      else kept.push(m);
    }
    const c = this.counts.post || (this.counts.post = { screened: 0, excluded: 0, caution: 0 });
    c.screened += msgs.length;
    c.excluded += excluded.length;
    if (excluded.length) {
      this.lastPosts = this.lastPosts || {};
      this.lastPosts[symbol] = { at: now, n: excluded.length, of: msgs.length, samples: excluded.slice(0, 3) };
      const keys = Object.keys(this.lastPosts);
      if (keys.length > 80) delete this.lastPosts[keys[0]];
    }
    return { kept, excluded };
  }

  view() {
    return {
      rules: RULES.map(({ id, label, w }) => ({ id, label, weight: w })).concat([{ id: 'warned', label: 'Names a provider under an official warning', weight: 3 }, { id: 'press', label: 'A press release', weight: 1 }]),
      how: 'Each rule that matches adds its weight. News is left out at 3 or more, unless it reports or warns about fraud; at 2 it is shown with a caution and the local AI takes a second look. Posts are left out for any bot pattern or a weight of 2. A match is a reason to look, not proof.',
      counts: this.counts,
      excluded: this.excluded.slice(0, 150).map((x) => ({ ...x, allowed: this.allowed(x.key) })),
      posts: this.lastPosts || {},
      overrides: Object.entries(this.overrides).map(([key, v]) => ({ key, ...v })).slice(-50),
    };
  }
}

module.exports = { FraudScreen, RULES, REPORTING };
