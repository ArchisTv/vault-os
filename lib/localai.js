'use strict';
// The local AI: a small model on this computer, run by Ollama (ollama.com), for
// the light, frequent work — screening sources for fraud, summarising video
// transcripts, rating headlines, answering from the notes. Claude stays for deep work.
//
// Kept within Vault OS's share of the computer (Settings, 20% unless changed):
//   - processor: num_thread = the share of the logical cores, less one thread of
//     headroom for the server and the window (16 threads at 20% → 2, measured
//     ~12.5% while it generates; 3 threads measured 19.5% alone, over the share
//     together with the rest of Vault OS);
//   - graphics card: off (num_gpu 0, and the server Vault OS starts sees no GPU).
//     Measured on the RTX 4060 with every layer on the card: 3.8 GB of its 8 GB
//     and up to 91% busy, far over the share;
//   - memory: one model loaded at a time, unloaded after 2 minutes idle; the model
//     with an 8,192-token context holds ~3.5 GB (about 11% of 32 GB);
//   - one request at a time (OLLAMA_NUM_PARALLEL=1), one job at a time here;
//   - background jobs wait while Vault OS is over its share (governor.js counts
//     the Ollama processes by name, since they are not always children of the
//     server); a question the owner asks runs at once, with the same caps;
//   - Ollama listens on 127.0.0.1 only, and runs at below-normal priority.
// If Ollama is not installed or is switched off in Settings, every caller gets
// `null` back and carries on without it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { readJson, writeJson } = require('./fetchutil');

const HOST = '127.0.0.1:11434';
const BASE = `http://${HOST}`;
const MODEL = 'qwen3.5:4b'; // Qwen 3.5, 4.2B parameters, Q4_K_M, Apache 2.0 (ollama.com/library/qwen3.5)
const MODEL_MB = 3700; // measured: 3.5 GB loaded with an 8k context, 3.9 GB with 32k
const CTX = 8192;
const CODE_CTX = 32768; // Local Claude: Claude Code's instructions and tools alone take most of 16k
const KEEP_ALIVE = '2m';

function findExe() {
  const local = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Ollama', 'ollama.exe');
  if (fs.existsSync(local)) return local;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    const f = path.join(dir, process.platform === 'win32' ? 'ollama.exe' : 'ollama');
    if (dir && fs.existsSync(f)) return f;
  }
  return null;
}

// The environment of the Ollama server Vault OS starts: the caps above.
function serveEnv(gpu = false) {
  const env = {
    ...process.env,
    OLLAMA_HOST: HOST,
    OLLAMA_NUM_PARALLEL: '1',
    OLLAMA_MAX_LOADED_MODELS: '1',
    OLLAMA_MAX_QUEUE: '4',
    OLLAMA_KEEP_ALIVE: KEEP_ALIVE,
    OLLAMA_CONTEXT_LENGTH: String(CTX),
    OLLAMA_FLASH_ATTENTION: '1',
    OLLAMA_KV_CACHE_TYPE: 'q8_0', // half the context memory of the default
    OLLAMA_NO_CLOUD: '1', // only models on this computer
  };
  if (!gpu) Object.assign(env, { CUDA_VISIBLE_DEVICES: '-1', HIP_VISIBLE_DEVICES: '-1', GGML_VK_VISIBLE_DEVICES: '-1' });
  return env;
}

class LocalAI {
  constructor({ dataDir, settings, governor, log, broadcast }) {
    this.settings = settings;
    this.governor = governor;
    this.log = log;
    this.broadcast = broadcast || (() => {});
    this.file = path.join(dataDir, 'localai.json');
    const saved = readJson(this.file, {}) || {};
    this.stats = { jobs: 0, failed: 0, tokensIn: 0, tokensOut: 0, genMs: 0, promptMs: 0, loads: 0, loadMs: 0, ...(saved.stats || {}) };
    this.recent = Array.isArray(saved.recent) ? saved.recent.slice(-40) : []; // the last jobs
    this.byKind = saved.byKind && typeof saved.byKind === 'object' ? saved.byKind : {};
    this.comparison = saved.comparison || null; // local against Claude headline ratings
    this.exe = findExe();
    this.version = null;
    this.up = false;
    this.child = null; // the server Vault OS started
    this.models = [];
    this.loaded = null; // from /api/ps
    this.queue = [];
    this.current = null;
    this.lastError = '';
    this.lastUsed = 0;
    this.pulling = null;
    this.checkedAt = 0;
    this.holders = new Set(); // Local Claude windows: the server stays up while one is open
    this.check().catch(() => {});
    setInterval(() => this.check().catch(() => {}), 60e3).unref();
    // The server it started stops after 15 idle minutes (the model itself unloads after 2).
    setInterval(() => {
      for (const pid of this.holders) { try { process.kill(pid, 0); } catch { this.holders.delete(pid); } }
      if (this.child && !this.current && !this.queue.length && !this.pulling && !this.holders.size && Date.now() - this.lastUsed > 15 * 60e3) this.stopServer('idle for 15 minutes');
    }, 60e3).unref();
  }

  get enabled() { return this.settings.values.localai !== false; }

  // Processor threads for the model: the share of the cores, less one for the rest of Vault OS.
  threads() {
    const cores = os.cpus().length;
    return Math.max(1, Math.floor((cores * this.governor.budget()) / 100) - 1);
  }

  options(extra = {}) { return { num_thread: this.threads(), num_gpu: 0, num_ctx: CTX, ...extra }; }

  save() {
    try { writeJson(this.file, { stats: this.stats, recent: this.recent.slice(-40), byKind: this.byKind, comparison: this.comparison }); } catch (e) { this.log(`local AI: could not save: ${e.message}`); }
  }

  async api(p, { body, timeoutMs = 3000, method } = {}) {
    const res = await fetch(`${BASE}${p}`, { method: method || (body ? 'POST' : 'GET'), body: body ? JSON.stringify(body) : undefined, headers: body ? { 'Content-Type': 'application/json' } : {}, signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let j = null;
    try { j = JSON.parse(text); } catch { /* not JSON */ }
    if (!res.ok) throw new Error((j && j.error) || `Ollama answered ${res.status}`);
    return j;
  }

  // Is Ollama there, which models does it have, what is loaded?
  async check() {
    this.exe = this.exe || findExe();
    this.checkedAt = Date.now();
    try {
      const v = await this.api('/api/version', { timeoutMs: 1500 });
      this.version = v && v.version;
      this.up = true;
      const tags = await this.api('/api/tags');
      this.models = ((tags && tags.models) || []).map((m) => ({ name: m.name, mb: Math.round(m.size / 1048576) }));
      const ps = await this.api('/api/ps');
      const m = ((ps && ps.models) || [])[0];
      this.loaded = m ? { name: m.name, mb: Math.round(m.size / 1048576), vramMB: Math.round((m.size_vram || 0) / 1048576), until: Date.parse(m.expires_at) || null, ctx: m.context_length || null } : null;
    } catch {
      this.up = false;
      this.loaded = null;
    }
    return this.up;
  }

  active() { return Boolean(this.current || this.loaded || this.pulling); }

  // Starts `ollama serve` with the caps, below normal priority, when no Ollama server answers.
  async ensureServer() {
    if (await this.check()) return true;
    if (!this.exe) throw new Error('Ollama is not installed. Install it from ollama.com (or: winget install Ollama.Ollama), then press Check again.');
    if (!this.child) {
      const child = spawn(this.exe, ['serve'], { env: serveEnv(false), windowsHide: true, stdio: 'ignore' });
      child.on('error', (e) => { this.lastError = `Ollama could not start: ${e.message}`; });
      child.on('exit', () => { if (this.child === child) this.child = null; });
      this.child = child;
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* it inherits the server's below-normal class anyway */ }
      this.log(`local AI: started Ollama (pid ${child.pid}) on ${HOST}, processor only, ${this.threads()} threads`);
    }
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (await this.check()) return true;
    }
    throw new Error('Ollama did not answer within 15 seconds.');
  }

  stopServer(why) {
    const c = this.child;
    if (!c) return;
    this.child = null;
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {});
    else c.kill();
    this.up = false;
    this.loaded = null;
    this.log(`local AI: stopped Ollama (${why})`);
  }

  // Switching it off: queued jobs are dropped, the model unloads, the server Vault OS started stops.
  async setEnabled(on) {
    if (on) return;
    for (const j of this.queue.splice(0)) j.reject(new Error('The local AI was switched off.'));
    if (this.current && this.current.abort) this.current.abort.abort();
    try { if (this.up) await this.api('/api/generate', { body: { model: MODEL, keep_alive: 0 }, timeoutMs: 5000 }); } catch { /* not loaded */ }
    this.stopServer('switched off in Settings');
  }

  hasModel() { return this.models.some((m) => m.name === MODEL); }

  // Two named copies of the model with the caps built in, so whatever uses them
  // — `ollama run vault-ai` by hand, or Local Claude — runs within the share:
  // vault-ai (8k context) and vault-code (32k context, which Claude Code needs).
  async ensureCapped() {
    if (!this.hasModel()) return false;
    const want = { 'vault-ai': CTX, 'vault-code': CODE_CTX };
    for (const [name, ctx] of Object.entries(want)) {
      const key = `${name}:${this.threads()}`;
      if (this.capped && this.capped[name] === key && this.models.some((m) => m.name === `${name}:latest`)) continue;
      await this.api('/api/create', { body: { model: name, from: MODEL, parameters: { num_ctx: ctx, num_thread: this.threads(), num_gpu: 0 }, stream: false }, timeoutMs: 60e3 });
      this.capped = { ...(this.capped || {}), [name]: key };
    }
    await this.check();
    return true;
  }

  // Downloads the model (about 3.3 GB) — only when the owner presses the button.
  async pull() {
    if (this.pulling) return;
    this.pulling = { at: Date.now(), status: 'starting', done: 0, total: 0 };
    try {
      await this.ensureServer();
      const res = await fetch(`${BASE}/api/pull`, { method: 'POST', body: JSON.stringify({ model: MODEL, stream: true }), headers: { 'Content-Type': 'application/json' } });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          try { const e = JSON.parse(line); if (e.error) throw new Error(e.error); this.pulling = { ...this.pulling, status: e.status || '', done: e.completed || this.pulling.done, total: e.total || this.pulling.total }; } catch (err) { if (err.message && !/JSON/.test(err.message)) throw err; }
        }
      }
      await this.check();
      this.log(`local AI: downloaded ${MODEL}`);
    } catch (e) {
      this.lastError = `Download failed: ${e.message}`;
      throw e;
    } finally {
      this.pulling = null;
      this.broadcast('localai', { at: Date.now() });
    }
  }

  // ---- the queue ----------------------------------------------------------------------

  // May the next background job start? Not while Vault OS is over its share, and not
  // when loading the model would take its memory over the share.
  roomFor(owner) {
    if (owner) return true;
    if (this.governor.over()) return false;
    if (this.loaded) return true;
    const u = this.governor.usage();
    return ((u.ramMB + MODEL_MB) / (os.totalmem() / 1048576)) * 100 <= u.budget;
  }

  // job: { kind, owner (true: the owner asked; runs now), run(signal) → result }
  enqueue(job) {
    if (!this.enabled) return Promise.resolve(null);
    if (!this.exe) return Promise.resolve(null);
    if (this.queue.length >= 50 && !job.owner) return Promise.resolve(null); // bounded: background work is dropped, not piled up
    return new Promise((resolve, reject) => {
      const entry = { ...job, at: Date.now(), resolve, reject };
      if (job.owner) this.queue.unshift(entry); else this.queue.push(entry);
      this.pump();
    });
  }

  async pump() {
    if (this.current || !this.queue.length) return;
    const next = this.queue[0];
    if (!this.roomFor(next.owner)) {
      // Over the share: background jobs wait, checked again every 15 s; those waiting over an hour are dropped.
      const stale = this.queue.filter((j) => !j.owner && Date.now() - j.at > 3600e3);
      for (const j of stale) { this.queue.splice(this.queue.indexOf(j), 1); j.resolve(null); }
      this.waitingSince = this.waitingSince || Date.now();
      clearTimeout(this.waitTimer);
      this.waitTimer = setTimeout(() => this.pump(), 15e3);
      if (this.waitTimer.unref) this.waitTimer.unref();
      return;
    }
    this.waitingSince = null;
    this.queue.shift();
    const abort = new AbortController();
    this.current = { kind: next.kind, owner: Boolean(next.owner), at: Date.now(), abort };
    this.broadcast('localai', { at: Date.now() });
    try {
      await this.ensureServer();
      if (!this.hasModel()) throw new Error(`The model ${MODEL} is not downloaded yet. Download it in the Local AI window.`);
      if (!this.capped) await this.ensureCapped().catch((e) => this.log(`local AI: could not make the capped models: ${e.message}`));
      next.resolve(await next.run(abort.signal));
    } catch (e) {
      this.lastError = e.message;
      if (next.owner) next.reject(e); else { next.resolve(null); this.log(`local AI: ${next.kind} failed: ${e.message}`); }
    } finally {
      this.current = null;
      this.lastUsed = Date.now();
      this.broadcast('localai', { at: Date.now() });
      setImmediate(() => this.pump());
    }
  }

  record(kind, j, ms, ok) {
    const inTok = (j && j.prompt_eval_count) || 0;
    const outTok = (j && j.eval_count) || 0;
    const gen = j && j.eval_duration ? j.eval_duration / 1e6 : 0;
    const pr = j && j.prompt_eval_duration ? j.prompt_eval_duration / 1e6 : 0;
    const load = j && j.load_duration ? j.load_duration / 1e6 : 0;
    this.stats.jobs++;
    if (!ok) this.stats.failed++;
    this.stats.tokensIn += inTok;
    this.stats.tokensOut += outTok;
    this.stats.genMs += gen;
    this.stats.promptMs += pr;
    if (load > 1000) { this.stats.loads++; this.stats.loadMs += load; }
    const k = this.byKind[kind] || (this.byKind[kind] = { n: 0, failed: 0, ms: 0 });
    k.n++; k.ms += ms; if (!ok) k.failed++;
    this.recent.push({ kind, at: Date.now(), ms: Math.round(ms), in: inTok, out: outTok, tps: gen ? Math.round((outTok / (gen / 1000)) * 10) / 10 : null, ptps: pr ? Math.round((inTok / (pr / 1000)) * 10) / 10 : null, ok });
    if (this.recent.length > 40) this.recent.shift();
    this.save();
  }

  // One answer. format: 'json' asks for JSON. Returns { text, json } or throws.
  async chat(messages, { kind = 'question', owner = false, json = false, maxTokens = 400, timeoutMs = 180e3, ctx, onToken } = {}) {
    return this.enqueue({
      kind,
      owner,
      run: async (signal) => {
        const t0 = Date.now();
        const both = AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : signal;
        const body = { model: MODEL, messages, stream: Boolean(onToken), think: false, keep_alive: KEEP_ALIVE, options: this.options({ num_predict: maxTokens, temperature: json ? 0.1 : 0.4, ...(ctx ? { num_ctx: ctx } : {}) }) };
        if (json) body.format = 'json';
        let last = null;
        let text = '';
        try {
          const res = await fetch(`${BASE}/api/chat`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, signal: both });
          if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || `Ollama answered ${res.status}`); }
          if (onToken) {
            const reader = res.body.getReader();
            const dec = new TextDecoder();
            let buf = '';
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              let i;
              while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i); buf = buf.slice(i + 1);
                if (!line.trim()) continue;
                const ev = JSON.parse(line);
                if (ev.error) throw new Error(ev.error);
                const piece = (ev.message && ev.message.content) || '';
                if (piece) { text += piece; onToken(piece); }
                if (ev.done) last = ev;
              }
            }
          } else {
            last = await res.json();
            text = (last.message && last.message.content) || '';
          }
          this.record(kind, last, Date.now() - t0, true);
        } catch (e) {
          this.record(kind, last, Date.now() - t0, false);
          throw new Error(e.name === 'TimeoutError' || /timeout/i.test(e.message) ? `The local AI did not finish within ${Math.round(timeoutMs / 1000)} s.` : e.message);
        }
        let parsed = null;
        if (json) {
          const a = text.indexOf('{');
          const b = text.lastIndexOf('}');
          try { parsed = a >= 0 && b > a ? JSON.parse(text.slice(a, b + 1)) : null; } catch { parsed = null; }
        }
        return { text: text.trim(), json: parsed, tokens: last ? { in: last.prompt_eval_count, out: last.eval_count } : null };
      },
    });
  }

  // A JSON answer to one prompt, for background work. null when the local AI is off, missing or busy too long.
  async ask(system, prompt, opts = {}) {
    try {
      const r = await this.chat([{ role: 'system', content: system }, { role: 'user', content: prompt }], { json: true, ...opts });
      return r ? r.json : null;
    } catch (e) {
      if (opts.owner) throw e;
      return null;
    }
  }

  view() {
    const s = this.stats;
    const g = this.governor.view();
    return {
      enabled: this.enabled,
      installed: Boolean(this.exe),
      exe: this.exe ? path.basename(this.exe) : null,
      version: this.version,
      up: this.up,
      startedHere: Boolean(this.child),
      model: MODEL,
      modelPresent: this.hasModel(),
      models: this.models,
      loaded: this.loaded,
      busy: this.current ? { kind: this.current.kind, owner: this.current.owner, since: this.current.at } : null,
      queue: this.queue.length,
      waitingSince: this.waitingSince || null,
      pulling: this.pulling,
      lastError: this.lastError,
      caps: {
        threads: this.threads(), cores: os.cpus().length, gpu: 'off (num_gpu 0, no GPU visible to the server Vault OS starts)', ctx: CTX, keepAlive: KEEP_ALIVE,
        parallel: 1, maxLoaded: 1, host: HOST, priority: 'below normal', modelMB: MODEL_MB, budget: g.budget,
      },
      use: g.ai || null,
      stats: {
        ...s,
        tps: s.genMs ? Math.round((s.tokensOut / (s.genMs / 1000)) * 10) / 10 : null,
        promptTps: s.promptMs ? Math.round((s.tokensIn / (s.promptMs / 1000)) * 10) / 10 : null,
        avgLoadS: s.loads ? Math.round(s.loadMs / s.loads / 100) / 10 : null,
      },
      byKind: this.byKind,
      recent: this.recent.slice(-12).reverse(),
      comparison: this.comparison,
    };
  }
}

module.exports = { LocalAI, MODEL, HOST, BASE, CODE_CTX, serveEnv, findExe };
