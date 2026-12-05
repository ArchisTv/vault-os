'use strict';
// Videos from verified, trusted channels only (channels.json: each channel's
// evidence and trust score; below the bar a channel is never read). New videos
// come from each channel's public RSS feed (no API key). Transcripts come from
// YouTube's captions through yt-dlp, when it is installed and YouTube lets it;
// otherwise the summary rests on the video's own description, and says so.
// The local AI summarises each video into its key claims; each claim is checked
// against the headlines Vault OS holds from other sources — a headline that
// mentions the same thing is support, not proof. Market videos give the outlook a
// small, labelled nudge (outlook.js). Nothing here writes notes: a button asks the
// researcher agent (Claude) to file a video as a source note through the loop.
//
// Stored in data/videos.json (the newest 120 videos) and data/videos/ (transcripts,
// gzipped, the newest 120, at most 200 kB each).

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { fetchText, readJson, writeJson } = require('./fetchutil');

const KEEP = 120;
const PER_CHANNEL = 6;
const MAX_AGE_DAYS = 60;
const TRANSCRIPTS_PER_RUN = 3;
const SUMMARIES_PER_RUN = 4;
const KHAN_KEEP = /(financ|econom|business|accounting|interest|inflation|tax|money|bank|invest|entrepreneur|market)/i;

function decode(s) {
  return String(s || '').replace(/&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k[0] === '#') { const cp = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10); return Number.isFinite(cp) ? String.fromCodePoint(cp) : m; }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[k];
  });
}

function parseChannelFeed(xml) {
  return (xml.match(/<entry>[\s\S]*?<\/entry>/g) || []).map((e) => {
    const g = (re) => { const m = re.exec(e); return m ? decode(m[1]).trim() : ''; };
    const id = g(/<yt:videoId>([^<]+)<\/yt:videoId>/);
    return { id, title: g(/<title>([^<]*)<\/title>/), at: Date.parse(g(/<published>([^<]+)<\/published>/)) || null, desc: g(/<media:description>([\s\S]*?)<\/media:description>/).slice(0, 1500), link: `https://www.youtube.com/watch?v=${id}` };
  }).filter((v) => /^[\w-]{11}$/.test(v.id));
}

// Captions in YouTube's json3 format, or WebVTT, to plain text.
function captionText(raw, ext) {
  if (ext === 'json3') {
    const j = JSON.parse(raw);
    return (j.events || []).map((ev) => (ev.segs || []).map((s) => s.utf8 || '').join('')).join(' ').replace(/\s+/g, ' ').trim();
  }
  const lines = raw.split(/\r?\n/).filter((l) => l && !/^WEBVTT|^\d\d:\d\d|-->|^Kind:|^Language:|^NOTE/.test(l)).map((l) => l.replace(/<[^>]+>/g, '').trim());
  const out = [];
  for (const l of lines) if (l && l !== out[out.length - 1]) out.push(l);
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

function wingetExe(pkgPrefix, exe) {
  const base = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Microsoft', 'WinGet', 'Packages');
  try {
    const dir = fs.readdirSync(base).find((d) => d.startsWith(pkgPrefix));
    if (dir && fs.existsSync(path.join(base, dir, exe))) return path.join(base, dir, exe);
  } catch { /* no winget folder */ }
  return null;
}

// Words that tell what a claim is about (lower case, no diacritics, no short or common words).
const COMMON = new Set('the and for with that this from have will been were they their about into over more than which what when where while would could should there these those other also only just very much many some such most your our are was has had not but can its it\'s new says said year years percent people'.split(' '));
function words(text) {
  const out = new Set();
  for (const w of String(text).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').split(/[^\p{L}\p{N}]+/u)) {
    if (w.length < 4 || COMMON.has(w)) continue;
    out.add(w.length > 7 ? w.slice(0, 7) : w);
  }
  return out;
}

class Videos {
  // headlines() → the current news items; companies: markets.Companies; fraud: FraudScreen; localai: LocalAI.
  constructor({ appDir, dataDir, log, localai, fraud, headlines = () => [], companies = null }) {
    this.log = log;
    this.localai = localai;
    this.fraud = fraud;
    this.headlines = headlines;
    this.companies = companies;
    this.dir = path.join(dataDir, 'videos');
    this.file = path.join(dataDir, 'videos.json');
    const cfg = readJson(path.join(appDir, 'channels.json'), {}) || {};
    this.bar = { identity: 2, sponsorship: 1, total: 6, ...(cfg.bar || {}) };
    this.channels = (Array.isArray(cfg.channels) ? cfg.channels : []).filter((c) => c && /^UC[\w-]{22}$/.test(c.id)).map((c) => {
      const parts = ['identity', 'record', 'coverage', 'sponsorship'].map((k) => [k, c[k] || { score: 0, why: 'not assessed' }]);
      const total = parts.reduce((t, [, v]) => t + (Number(v.score) || 0), 0);
      const score = Object.fromEntries(parts.map(([k, v]) => [k, Number(v.score) || 0]));
      const passes = score.identity >= this.bar.identity && score.sponsorship >= this.bar.sponsorship && total >= this.bar.total;
      return { id: c.id, name: String(c.name), topics: c.topics || [], tests: Object.fromEntries(parts), total, passes, checked: c.checked || '' };
    });
    const saved = readJson(this.file, {}) || {};
    this.decisions = saved.decisions || {}; // channel id → 'approved' | 'rejected'
    this.videos = Array.isArray(saved.videos) ? saved.videos : [];
    this.feeds = saved.feeds || {}; // channel id → { at, ok, error, n }
    this.blockedUntil = saved.blockedUntil || 0; // YouTube refused captions (HTTP 429): wait
    this.lastRun = saved.lastRun || null;
    this.ytdlp = wingetExe('yt-dlp.yt-dlp_', 'yt-dlp.exe');
    this.deno = wingetExe('DenoLand.Deno_', 'deno.exe');
    this.running = false;
  }

  save() {
    this.videos.sort((a, b) => (b.at || 0) - (a.at || 0));
    const drop = this.videos.slice(KEEP);
    this.videos = this.videos.slice(0, KEEP);
    for (const v of drop) { try { fs.unlinkSync(path.join(this.dir, `${v.id}.txt.gz`)); } catch { /* none */ } }
    try { writeJson(this.file, { decisions: this.decisions, videos: this.videos, feeds: this.feeds, blockedUntil: this.blockedUntil, lastRun: this.lastRun }); } catch (e) { this.log(`videos: could not save: ${e.message}`); }
  }

  // A channel is read only when it passes the bar and the owner has not rejected it.
  used(c) { return c.passes && this.decisions[c.id] !== 'rejected'; }

  setDecision(id, decision) {
    const c = this.channels.find((x) => x.id === id);
    if (!c) throw new Error('No such channel.');
    if (decision === 'approved' && !c.passes) throw new Error(`${c.name} is below the bar (${c.total} of 8), so it can't be approved.`);
    if (decision === 'approved' || decision === 'rejected') this.decisions[id] = decision; else delete this.decisions[id];
    this.save();
  }

  async refresh({ line = () => {} } = {}) {
    if (this.running) return 'Already running.';
    this.running = true;
    try {
      let fresh = 0;
      const byId = new Map(this.videos.map((v) => [v.id, v]));
      const cutoff = Date.now() - MAX_AGE_DAYS * 864e5;
      for (const c of this.channels.filter((x) => this.used(x))) {
        try {
          const list = parseChannelFeed(await fetchText(`https://www.youtube.com/feeds/videos.xml?channel_id=${c.id}`, { timeoutMs: 15000 }))
            .filter((v) => v.at && v.at > cutoff && (c.name !== 'Khan Academy' || KHAN_KEEP.test(v.title)))
            .slice(0, PER_CHANNEL);
          for (const v of list) {
            const old = byId.get(v.id);
            const screen = this.fraud ? this.fraud.screen('video', { id: v.id, title: v.title, text: v.desc.slice(0, 600), source: c.name, link: v.link }) : { verdict: 'ok', hits: [] };
            byId.set(v.id, { ...(old || {}), ...v, channel: c.id, channelName: c.name, topics: c.topics, screen: { verdict: screen.verdict, hits: (screen.hits || []).map((h) => h.label), key: screen.key } });
            if (!old) fresh++;
          }
          this.feeds[c.id] = { at: Date.now(), ok: true, n: list.length };
        } catch (e) {
          this.feeds[c.id] = { at: Date.now(), ok: false, error: String(e.message).slice(0, 100) };
        }
      }
      // Channels the owner rejected, or that fell below the bar, leave with their videos.
      this.videos = [...byId.values()].filter((v) => { const c = this.channels.find((x) => x.id === v.channel); return c && this.used(c); });
      line(`${fresh} new videos from ${this.channels.filter((x) => this.used(x)).length} channels`);
      const t = await this.transcripts(line);
      this.save();
      const s = await this.summaries(line);
      this.lastRun = { at: Date.now(), fresh, transcripts: t, summaries: s };
      this.save();
      return `${fresh} new videos; ${t} transcripts; ${s} summaries.`;
    } finally {
      this.running = false;
    }
  }

  // Captions through yt-dlp, a few per run, paced; HTTP 429 from YouTube pauses this for 12 hours.
  async transcripts(line) {
    if (!this.ytdlp) return 0;
    if (Date.now() < this.blockedUntil) { line('YouTube asked us to slow down; transcripts wait'); return 0; }
    fs.mkdirSync(this.dir, { recursive: true });
    let n = 0;
    for (const v of this.videos.filter((x) => !x.transcript && x.screen.verdict !== 'exclude').slice(0, TRANSCRIPTS_PER_RUN)) {
      const r = await this.fetchCaptions(v.id);
      v.transcript = { at: Date.now(), ok: Boolean(r.text), chars: r.text ? r.text.length : 0, error: r.error || null };
      if (r.text) { fs.writeFileSync(path.join(this.dir, `${v.id}.txt.gz`), zlib.gzipSync(r.text.slice(0, 200000))); n++; }
      if (r.limited) { this.blockedUntil = Date.now() + 12 * 3600e3; this.log('videos: YouTube refused captions (HTTP 429); trying again in 12 hours'); break; }
      await new Promise((res) => setTimeout(res, 8000));
    }
    return n;
  }

  fetchCaptions(id) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vos-subs-'));
    const args = ['--ignore-config', '--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', 'en,en-US,en-GB,lv', '--sub-format', 'json3/vtt', '--no-playlist', '--sleep-subtitles', '2', '-o', '%(id)s.%(ext)s', '-P', tmp];
    if (this.deno) args.unshift('--js-runtimes', `deno:${this.deno}`);
    args.push(`https://www.youtube.com/watch?v=${id}`);
    return new Promise((resolve) => {
      let err = '';
      let child;
      try { child = spawn(this.ytdlp, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); } catch (e) { resolve({ error: e.message }); return; }
      const kill = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 120e3);
      child.stderr.on('data', (d) => { if (err.length < 4000) err += d; });
      child.on('error', (e) => { clearTimeout(kill); resolve({ error: e.message }); });
      child.on('close', () => {
        clearTimeout(kill);
        let text = '';
        try {
          const f = fs.readdirSync(tmp).find((x) => /\.(json3|vtt)$/.test(x));
          if (f) text = captionText(fs.readFileSync(path.join(tmp, f), 'utf8'), f.endsWith('.json3') ? 'json3' : 'vtt');
        } catch { text = ''; }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp */ }
        const limited = /HTTP Error 429/.test(err);
        resolve({ text, limited, error: text ? null : limited ? 'YouTube refused captions (HTTP 429)' : (err.split('\n').find((l) => /ERROR/.test(l)) || 'no captions').replace(/^ERROR:\s*/, '').slice(0, 160) });
      });
    });
  }

  transcript(id) {
    try { return zlib.gunzipSync(fs.readFileSync(path.join(this.dir, `${id}.txt.gz`))).toString('utf8'); } catch { return ''; }
  }

  // The local AI summarises a few videos per run, in the background (it waits while Vault OS is over its share).
  async summaries(line) {
    if (!this.localai || !this.localai.enabled) return 0;
    let n = 0;
    const todo = this.videos.filter((v) => !v.summary && v.screen.verdict !== 'exclude' && (v.transcript || !this.ytdlp || Date.now() < this.blockedUntil)).slice(0, SUMMARIES_PER_RUN);
    for (const v of todo) {
      const ok = await this.summarise(v);
      if (ok) { n++; line(`summarised: ${v.title.slice(0, 60)}`); }
    }
    return n;
  }

  async summarise(v, { owner = false } = {}) {
    const text = this.transcript(v.id);
    const basis = text ? 'transcript' : 'description';
    const body = (text || v.desc || '').slice(0, 14000);
    if (body.length < 80) { v.summary = { at: Date.now(), basis, none: 'Too little text to summarise (no transcript, a short description).' }; return false; }
    const markets = (v.topics || []).includes('markets');
    const system = [
      'You summarise one video for a small-business owner in Latvia. Use only the text given. Never add facts.',
      'Reply with JSON only: {"summary":"at most three sentences","claims":[{"claim":"one checkable statement from the video","kind":"fact|forecast|opinion"}]' + (markets ? ',"tickers":[{"ticker":"SYMBOL","lean":"up|down|none"}]' : '') + '}',
      'At most five claims. ' + (markets ? 'tickers: only shares, funds, currencies or crypto the speaker clearly says will rise or fall; [] when none.' : ''),
    ].join('\n');
    const prompt = `Channel: ${v.channelName}\nTitle: ${v.title}\n${basis === 'transcript' ? 'Transcript' : 'Description (no transcript was available)'}:\n${body}`;
    let j = null;
    try { j = await this.localai.ask(system, prompt, { kind: 'video summary', owner, maxTokens: 450, timeoutMs: 300e3, ctx: 8192 }); } catch (e) { if (owner) throw e; }
    if (!j || typeof j.summary !== 'string') return false;
    const news = this.headlines();
    const claims = (Array.isArray(j.claims) ? j.claims : []).slice(0, 5).map((c) => ({ claim: String((c && c.claim) || '').slice(0, 300), kind: ['fact', 'forecast', 'opinion'].includes(c && c.kind) ? c.kind : 'opinion' })).filter((c) => c.claim)
      .map((c) => ({ ...c, backed: this.check(c.claim, news, v.channelName) }));
    const tickers = markets && Array.isArray(j.tickers) ? j.tickers.map((t) => ({ ticker: String((t && t.ticker) || '').toUpperCase().replace(/[^A-Z0-9.^=-]/g, '').slice(0, 12), lean: ['up', 'down'].includes(t && t.lean) ? t.lean : 'none' }))
      .filter((t) => t.ticker && t.lean !== 'none' && (!this.companies || this.companies.byTicker.has(t.ticker))).slice(0, 6) : [];
    v.summary = { at: Date.now(), basis, text: j.summary.slice(0, 800), claims, tickers, by: `local AI (${this.localai.view().model})` };
    this.save();
    return true;
  }

  // Headlines from other sources that share at least three telling words with a claim: support, not proof.
  check(claim, items, channelName) {
    const w = words(claim);
    if (w.size < 3) return [];
    const out = [];
    for (const it of items) {
      if (!it || it.source === channelName) continue;
      const iw = words(`${it.title} ${it.desc || ''}`);
      let shared = 0;
      for (const x of w) if (iw.has(x)) shared++;
      if (shared >= 3) out.push({ title: it.title, source: it.source, link: /^https?:\/\//i.test(it.link || '') ? it.link : null, shared });
      if (out.length >= 6) break;
    }
    return out.sort((a, b) => b.shared - a.shared).slice(0, 2);
  }

  // For the outlook: what trusted market videos of the last 14 days lean on this instrument.
  leanOf(ticker) {
    const cutoff = Date.now() - 14 * 864e5;
    let sum = 0;
    let n = 0;
    const channels = new Set();
    for (const v of this.videos) {
      if (!v.summary || !v.summary.tickers || (v.at || 0) < cutoff || v.screen.verdict === 'exclude') continue;
      for (const t of v.summary.tickers) if (t.ticker === ticker) { sum += t.lean === 'up' ? 1 : -1; n++; channels.add(v.channelName); }
    }
    return n ? { lean: sum / n, n, channels: [...channels] } : null;
  }

  view() {
    return {
      bar: this.bar,
      tools: { ytdlp: Boolean(this.ytdlp), deno: Boolean(this.deno), localai: Boolean(this.localai && this.localai.enabled) },
      blockedUntil: this.blockedUntil > Date.now() ? this.blockedUntil : null,
      lastRun: this.lastRun,
      running: this.running,
      channels: this.channels.map((c) => ({ ...c, decision: this.decisions[c.id] || null, used: this.used(c), feed: this.feeds[c.id] || null, videos: this.videos.filter((v) => v.channel === c.id).length })),
      videos: this.videos.slice(0, 60).map((v) => ({ ...v, desc: v.desc ? v.desc.slice(0, 400) : '' })),
    };
  }
}

module.exports = { Videos, parseChannelFeed, captionText };
