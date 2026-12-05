'use strict';
// The monitor: how much of the computer Vault OS uses, what it is doing, and
// where it could do better.
//   - Every 5 seconds: Vault OS's share of the processor, its memory, how long
//     the server took to react (event-loop delay), the whole computer's
//     processor and memory use, and what Vault OS was working on.
//   - Every source it reads on the internet: how often, how fast, how often it failed.
//   - Every route the window asks for: how long the answer took.
//   - The window itself reports its memory and any moment it froze (long tasks).
//   - While the Monitor window is open: the graphics card (nvidia-smi, when there
//     is one) and the programs using the most memory and processor (one
//     PowerShell process that samples every 5 seconds and stops a minute after
//     the window closes).
// From all of it, findings: what is slow, failing, growing or heavy — with
// what to do. Everything stays on this computer.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { monitorEventLoopDelay, performance } = require('perf_hooks');
const { readJson, writeJson } = require('./fetchutil');

const SAMPLE_MS = 5000;
const LIVE_MAX = 720; // one hour of 5-second samples
const MIN_MAX = 1440; // one day of minutes
const MB = 1024 * 1024;

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

const SAMPLER = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$cores = [Environment]::ProcessorCount
$prev = @{}
$prevT = $null
$smi = (Get-Command nvidia-smi -ErrorAction SilentlyContinue).Source
while ($true) {
  $now = [DateTime]::UtcNow
  $groups = @{}
  $cur = @{}
  foreach ($p in (Get-CimInstance Win32_Process -Property ProcessId,Name,WorkingSetSize,KernelModeTime,UserModeTime)) {
    $t = [double]$p.KernelModeTime + [double]$p.UserModeTime
    $cur[[int]$p.ProcessId] = $t
    $cpu = 0
    if ($prevT -and $prev.ContainsKey([int]$p.ProcessId)) { $cpu = ($t - $prev[[int]$p.ProcessId]) / 1e7 }
    $n = ($p.Name -replace '\.exe$','')
    if (-not $groups.ContainsKey($n)) { $groups[$n] = @{ n = 0; mem = 0.0; cpu = 0.0 } }
    $g = $groups[$n]; $g.n++; $g.mem += [double]$p.WorkingSetSize; $g.cpu += $cpu
  }
  $dt = 0; if ($prevT) { $dt = ($now - $prevT).TotalSeconds }
  $prev = $cur; $prevT = $now
  $list = foreach ($k in $groups.Keys) { $v = $groups[$k]; [pscustomobject]@{ name = $k; n = $v.n; mb = [math]::Round($v.mem / 1MB); cpu = $(if ($dt -gt 0) { [math]::Round(100 * $v.cpu / ($dt * $cores), 1) } else { $null }) } }
  $gpu = $null
  if ($smi) {
    $o = & $smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>$null | Select-Object -First 1
    if ($o) { $f = $o.Split(','); $gpu = [pscustomobject]@{ name = $f[0].Trim(); util = [double]$f[1]; memUsed = [double]$f[2]; memTotal = [double]$f[3]; temp = [double]$f[4] } }
  }
  $out = [pscustomobject]@{
    at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    mem = @($list | Sort-Object mb -Descending | Select-Object -First 8)
    cpu = @($list | Where-Object { $_.cpu -ne $null } | Sort-Object cpu -Descending | Select-Object -First 6)
    gpu = $gpu
  }
  [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress -Depth 4))
  Start-Sleep -Seconds 4
}
`;

class Monitor {
  constructor({ dataDir, log, broadcast }) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'monitor.json');
    this.log = log;
    this.broadcast = broadcast;
    this.cores = os.cpus().length;
    this.cpuModel = (os.cpus()[0] || {}).model || '';
    this.started = Date.now();
    const saved = readJson(this.file, {});
    this.minutes = Array.isArray(saved.minutes) ? saved.minutes.filter((m) => Date.now() - m.at < 24 * 3600e3) : [];
    // Hour averages for 30 days, built from the minutes.
    this.hours = Array.isArray(saved.hours) ? saved.hours.filter((m) => Date.now() - m.at < 30 * 864e5) : [];
    // Processor time by what was running: day → { work: core-seconds }, 30 days.
    this.cpuDays = saved.cpuDays && typeof saved.cpuDays === 'object' ? saved.cpuDays : {};
    this.extra = null; // () → { kids, kidsMB, vgpu, lvl } from the governor
    if (!this.hours.length) for (const h of new Set(this.minutes.map((m) => Math.floor(m.at / 3600e3) * 3600e3))) this.rollHour(h);
    this.stalls = Array.isArray(saved.stalls) ? saved.stalls.slice(-50) : [];
    this.opsStats = saved.ops || {}; // name → { n, ms, max, errors, lastMs, lastAt, lastError }
    this.live = [];
    this.minuteAcc = null;
    this.hosts = new Map(); // host → { calls: [{at, ms, err}] }
    this.routes = new Map(); // route → { n, ms, max, slow: 0 }
    this.active = new Map(); // token → { name, since }
    this.seq = 0;
    this.client = null;
    this.pc = null; // the sampler's last report
    this.gpu = null; // nvidia-smi now and then
    this.watchUntil = 0;
    this.sampler = null;
    this.smi = null;
    this.loop = monitorEventLoopDelay({ resolution: 10 });
    this.loop.enable();
    this.lastCpu = process.cpuUsage();
    this.lastAt = performance.now();
    this.lastSys = cpuTimes();
    this.instrumentFetch();
    setInterval(() => this.sample(), SAMPLE_MS).unref();
    setInterval(() => this.save(), 10 * 60e3).unref();
    setInterval(() => this.checkWatch(), 15e3).unref();
    // The graphics card, once a minute even when nobody watches (cheap: one nvidia-smi call).
    this.findSmi();
    setInterval(() => { if (Date.now() > this.watchUntil) this.readGpu(); }, 60e3).unref();
  }

  save() {
    const keep = Object.keys(this.cpuDays).sort().slice(-30);
    this.cpuDays = Object.fromEntries(keep.map((d) => [d, this.cpuDays[d]]));
    try { writeJson(this.file, { minutes: this.minutes, hours: this.hours, stalls: this.stalls, ops: this.opsStats, cpuDays: this.cpuDays }); } catch { /* next time */ }
  }

  // Core-seconds of processor time, for "what uses the most". A day:
  // { total: the server's own time, in: { work: its time from start to end }, ext: { program: time } }.
  // kind 'total' = the server's whole time (from the samples); 'in' = one piece of
  // the server's work; 'ext' = a program it started (measured by the governor's probe).
  addCpu(name, sec, kind = 'ext') {
    if (!(sec > 0)) return;
    const d = new Date();
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    let row = this.cpuDays[day];
    if (!row || typeof row.in !== 'object') row = this.cpuDays[day] = { total: 0, in: {}, ext: {} };
    if (kind === 'total') { row.total = Math.round((row.total + sec) * 100) / 100; return; }
    const map = kind === 'in' ? row.in : row.ext;
    map[name] = Math.round(((map[name] || 0) + sec) * 100) / 100;
  }

  // What used the most processor time: today, the last 7 and 30 days. The server's
  // time not inside any tracked work is "other": answering the windows, timers.
  // Work that overlaps counts its shared time in each.
  cpuBy() {
    const days = Object.keys(this.cpuDays).filter((d) => this.cpuDays[d] && typeof this.cpuDays[d].in === 'object').sort();
    const sum = (list) => {
      const t = {};
      let total = 0;
      let inside = 0;
      for (const d of list) {
        const r = this.cpuDays[d];
        total += r.total || 0;
        for (const [k, v] of Object.entries(r.in)) { t[k] = (t[k] || 0) + v; inside += v; }
        for (const [k, v] of Object.entries(r.ext)) t[k] = (t[k] || 0) + v;
      }
      const other = Math.max(0, total - inside);
      if (other) t['other server work (answering windows, timers)'] = other;
      const all = Object.values(t).reduce((a, b) => a + b, 0);
      return { total: all, rows: Object.entries(t).map(([name, sec]) => ({ name, sec: Math.round(sec * 10) / 10, share: all ? sec / all : 0 })).sort((a, b) => b.sec - a.sec) };
    };
    return { today: sum(days.slice(-1)), week: sum(days.slice(-7)), month: sum(days), days: days.length };
  }

  // ---- what Vault OS is doing --------------------------------------------------------------

  // Marks work as in progress; the returned function ends it.
  begin(name) {
    const token = ++this.seq;
    this.active.set(token, { name, since: Date.now(), cpu0: process.cpuUsage() });
    return (err) => {
      const a = this.active.get(token);
      this.active.delete(token);
      if (!a) return;
      const ms = Date.now() - a.since;
      // The server's processor time while it ran (worker threads included).
      const du = process.cpuUsage(a.cpu0);
      this.addCpu(name, (du.user + du.system) / 1e6, 'in');
      const s = this.opsStats[name] || (this.opsStats[name] = { n: 0, ms: 0, max: 0, errors: 0 });
      s.n++; s.ms += ms; s.max = Math.max(s.max, ms); s.lastMs = ms; s.lastAt = Date.now();
      if (err) { s.errors++; s.lastError = String(err.message || err).slice(0, 200); }
    };
  }

  // Wraps a promise-returning function so each call is tracked.
  track(name, fn) {
    return (...args) => {
      const end = this.begin(name);
      let p;
      try { p = Promise.resolve(fn(...args)); } catch (e) { end(e); throw e; }
      p.then(() => end(), (e) => end(e));
      return p;
    };
  }

  instrumentFetch() {
    const orig = globalThis.fetch;
    if (!orig || orig.vaultMonitored) return;
    const self = this;
    const wrapped = async function fetchMonitored(input, init) {
      let host = '';
      try { host = new URL(typeof input === 'string' ? input : input.url).host; } catch { /* odd url */ }
      const t0 = performance.now();
      try {
        const res = await orig(input, init);
        self.recordHost(host, performance.now() - t0, res.ok ? null : `HTTP ${res.status}`);
        return res;
      } catch (e) {
        self.recordHost(host, performance.now() - t0, e && e.name === 'TimeoutError' ? 'timed out' : String((e && e.message) || e).slice(0, 120));
        throw e;
      }
    };
    wrapped.vaultMonitored = true;
    globalThis.fetch = wrapped;
  }

  recordHost(host, ms, err) {
    if (!host) return;
    const h = this.hosts.get(host) || { calls: [] };
    h.calls.push({ at: Date.now(), ms: Math.round(ms), err });
    const cutoff = Date.now() - 24 * 3600e3;
    while (h.calls.length && (h.calls[0].at < cutoff || h.calls.length > 3000)) h.calls.shift();
    this.hosts.set(host, h);
  }

  route(name, ms, status) {
    const r = this.routes.get(name) || { n: 0, ms: 0, max: 0, slow: 0, errors: 0 };
    r.n++; r.ms += ms; r.max = Math.max(r.max, ms);
    if (ms > 1000) r.slow++;
    if (status >= 500) r.errors++;
    this.routes.set(name, r);
  }

  clientReport(body) {
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    const long = Array.isArray(body.longTasks) ? body.longTasks.slice(0, 50).map((t) => ({ at: num(t.at), ms: num(t.ms), apps: Array.isArray(t.apps) ? t.apps.slice(0, 8).map(String) : [] })) : [];
    const prev = this.client && Date.now() - this.client.at < 15 * 60e3 ? this.client.longTasks : [];
    this.client = {
      at: Date.now(),
      heapMB: num(body.heapMB),
      heapLimitMB: num(body.heapLimitMB),
      dom: num(body.dom),
      fps: num(body.fps),
      windows: Array.isArray(body.windows) ? body.windows.slice(0, 20).map(String) : [],
      longTasks: [...prev, ...long].filter((t) => Date.now() - t.at < 15 * 60e3).slice(-200),
    };
  }

  // ---- the computer, while someone watches ------------------------------------------------------

  watch() {
    this.watchUntil = Date.now() + 60e3;
    if (!this.sampler && process.platform === 'win32') this.startSampler();
  }

  checkWatch() {
    if (this.sampler && Date.now() > this.watchUntil) {
      try { this.sampler.kill(); } catch { /* gone */ }
      this.sampler = null;
    }
  }

  startSampler() {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    this.sampler = child;
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('{')) continue;
        try {
          const v = JSON.parse(line);
          this.pc = { at: Date.now(), mem: [].concat(v.mem || []), cpu: [].concat(v.cpu || []) };
          if (v.gpu) this.gpu = { at: Date.now(), ...v.gpu };
        } catch { /* partial line */ }
      }
    });
    child.on('exit', () => { if (this.sampler === child) this.sampler = null; });
    child.on('error', (e) => { this.log(`monitor: the sampler could not start: ${e.message}`); this.sampler = null; });
    child.stdin.end(SAMPLER);
  }

  findSmi() {
    if (process.platform !== 'win32') return;
    const p = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'nvidia-smi.exe');
    this.smi = fs.existsSync(p) ? p : null;
    if (this.smi) this.readGpu();
  }

  readGpu() {
    if (!this.smi) return;
    execFile(this.smi, ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 5000 }, (err, out) => {
      if (err || !out) return;
      const f = String(out).split('\n')[0].split(',');
      if (f.length >= 5) this.gpu = { at: Date.now(), name: f[0].trim(), util: Number(f[1]), memUsed: Number(f[2]), memTotal: Number(f[3]), temp: Number(f[4]) };
    });
  }

  // ---- samples ------------------------------------------------------------------------------------

  sample() {
    const now = performance.now();
    const dt = now - this.lastAt;
    const cu = process.cpuUsage(this.lastCpu);
    this.lastCpu = process.cpuUsage();
    this.lastAt = now;
    const sys = cpuTimes();
    const dTotal = sys.total - this.lastSys.total;
    const dIdle = sys.idle - this.lastSys.idle;
    this.lastSys = sys;
    const mem = process.memoryUsage();
    const loopP99 = this.loop.percentile(99) / 1e6;
    const loopMax = this.loop.max / 1e6;
    this.loop.reset();
    const ops = [...new Set([...this.active.values()].map((a) => a.name))];
    // The server's whole processor time (worker threads included); each piece of work adds its own when it ends.
    this.addCpu('server', (cu.user + cu.system) / 1e6, 'total');
    let ex = {};
    try { ex = (this.extra && this.extra()) || {}; } catch { /* none */ }
    const s = {
      at: Date.now(),
      cpu: Math.round((((cu.user + cu.system) / 1000) / (dt * this.cores)) * 1000) / 10, // % of the whole computer
      pcCpu: dTotal > 0 ? Math.round((1 - dIdle / dTotal) * 1000) / 10 : null,
      rss: Math.round(mem.rss / MB),
      heap: Math.round(mem.heapUsed / MB),
      pcUsed: Math.round((os.totalmem() - os.freemem()) / MB),
      pcTotal: Math.round(os.totalmem() / MB),
      loop: Math.round(loopP99 * 10) / 10,
      loopMax: Math.round(loopMax),
      gpu: this.gpu && Date.now() - this.gpu.at < 90e3 ? this.gpu.util : null,
      gpuMem: this.gpu && Date.now() - this.gpu.at < 90e3 ? this.gpu.memUsed : null,
      win: this.client && Date.now() - this.client.at < 60e3 ? this.client.heapMB : null,
      kids: ex.kids ?? null, // programs it started: % of the computer's processor
      kidsMB: ex.kidsMB ?? null,
      vgpu: ex.vgpu ?? null, // Vault OS's own graphics share
      lvl: ex.lvl ?? 0, // 0 within its share, 1 near, 2 over
      ops,
    };
    this.live.push(s);
    if (this.live.length > LIVE_MAX) this.live.shift();
    if (loopMax > 250 && Date.now() - this.started > 60e3) {
      this.stalls.push({ at: s.at, ms: Math.round(loopMax), ops });
      if (this.stalls.length > 50) this.stalls.shift();
    }
    // Minute averages for the day view.
    const minute = Math.floor(s.at / 60e3) * 60e3;
    if (!this.minuteAcc || this.minuteAcc.at !== minute) {
      if (this.minuteAcc && this.minuteAcc.k) {
        const a = this.minuteAcc;
        this.minutes.push({ at: a.at, cpu: r1(a.cpu / a.k), cpuMax: r1(a.cpuMax), pcCpu: a.pcK ? r1(a.pcCpu / a.pcK) : null, rss: Math.round(a.rss / a.k), pcUsed: Math.round(a.pcUsed / a.k), loopMax: Math.round(a.loopMax), gpu: a.gpuK ? r1(a.gpu / a.gpuK) : null, kids: s.kids, kidsMB: s.kidsMB, vgpu: s.vgpu, lvl: a.lvl });
        if (this.minutes.length > MIN_MAX) this.minutes.shift();
        this.rollHour(a.at);
      }
      this.minuteAcc = { at: minute, k: 0, cpu: 0, cpuMax: 0, pcCpu: 0, pcK: 0, rss: 0, pcUsed: 0, loopMax: 0, gpu: 0, gpuK: 0, lvl: 0 };
    }
    const a = this.minuteAcc;
    a.k++; a.cpu += s.cpu; a.cpuMax = Math.max(a.cpuMax, s.cpu); a.rss += s.rss; a.pcUsed += s.pcUsed; a.loopMax = Math.max(a.loopMax, s.loopMax);
    a.lvl = Math.max(a.lvl, s.lvl || 0);
    if (s.pcCpu !== null) { a.pcCpu += s.pcCpu; a.pcK++; }
    if (s.gpu !== null) { a.gpu += s.gpu; a.gpuK++; }
    this.broadcast('monitor', { at: s.at, cpu: s.cpu, pcCpu: s.pcCpu, rss: s.rss, pcUsed: s.pcUsed, pcTotal: s.pcTotal, gpu: s.gpu, loop: s.loop, kids: s.kids, kidsMB: s.kidsMB, vgpu: s.vgpu, lvl: s.lvl, ops });
  }

  // The hour the minute belongs to, (re)built from that hour's minutes.
  rollHour(at) {
    const hour = Math.floor(at / 3600e3) * 3600e3;
    const ms = this.minutes.filter((m) => m.at >= hour && m.at < hour + 3600e3);
    if (!ms.length) return;
    const avg = (f) => { const v = ms.map(f).filter(Number.isFinite); return v.length ? r1(v.reduce((t, x) => t + x, 0) / v.length) : null; };
    const row = {
      at: hour,
      n: ms.length,
      cpu: avg((m) => m.cpu),
      cpuMax: r1(Math.max(...ms.map((m) => m.cpuMax || 0))),
      total: avg((m) => m.cpu + (m.kids || 0)),
      rss: avg((m) => m.rss),
      rssMax: Math.max(...ms.map((m) => m.rss || 0)),
      ram: avg((m) => m.rss + (m.kidsMB || 0)),
      pcCpu: avg((m) => m.pcCpu),
      gpu: avg((m) => m.gpu),
      vgpu: avg((m) => m.vgpu),
      over: ms.filter((m) => m.lvl === 2).length,
    };
    const last = this.hours[this.hours.length - 1];
    if (last && last.at === hour) this.hours[this.hours.length - 1] = row; else this.hours.push(row);
    while (this.hours.length > 720) this.hours.shift();
  }

  now() { return this.live[this.live.length - 1] || null; }

  // The whole computer's load over the last minute, for the learner's "wait while busy".
  load() {
    const recent = this.live.slice(-12).filter((s) => s.pcCpu !== null);
    const cpu = recent.length ? recent.reduce((t, s) => t + s.pcCpu, 0) / recent.length : 0;
    return { cpu, freeMB: os.freemem() / MB };
  }

  peakSince(at) {
    let peak = 0;
    for (const s of this.live) if (s.at >= at) peak = Math.max(peak, s.cpu);
    return peak;
  }

  // ---- what to improve ----------------------------------------------------------------------------

  hostView() {
    const hour = Date.now() - 3600e3;
    return [...this.hosts].map(([host, h]) => {
      const calls = h.calls.filter((c) => c.at >= hour);
      const day = h.calls;
      const errs = calls.filter((c) => c.err);
      const ms = calls.map((c) => c.ms).sort((x, y) => x - y);
      const last = h.calls[h.calls.length - 1];
      const lastErr = [...h.calls].reverse().find((c) => c.err);
      return {
        host,
        hour: calls.length,
        day: day.length,
        errors: errs.length,
        dayErrors: day.filter((c) => c.err).length,
        avg: ms.length ? Math.round(ms.reduce((t, x) => t + x, 0) / ms.length) : null,
        p95: ms.length ? ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.95))] : null,
        lastAt: last ? last.at : null,
        lastError: lastErr ? { at: lastErr.at, text: lastErr.err } : null,
      };
    }).sort((a, b) => b.day - a.day);
  }

  findings(extra = {}) {
    const out = [];
    const add = (level, title, text, action) => out.push({ level, title, text, action: action || null });
    const now = this.now();
    // The server stalled.
    const recentStalls = this.stalls.filter((s) => Date.now() - s.at < 6 * 3600e3);
    if (recentStalls.length) {
      const worst = recentStalls.reduce((m, s) => (s.ms > m.ms ? s : m));
      add('warn', `The server stalled ${recentStalls.length} time${recentStalls.length === 1 ? '' : 's'} in 6 hours`,
        `The longest was ${(worst.ms / 1000).toFixed(1)} s${worst.ops.length ? `, while it was doing: ${worst.ops.join(', ')}` : ''}. During a stall the windows wait for answers.`,
        'Move that work to a worker thread or split it into smaller steps.');
    }
    // Sources failing or slow.
    for (const h of this.hostView()) {
      if (h.hour >= 3 && h.errors / h.hour >= 0.25) add('warn', `${h.host} is failing`, `${h.errors} of ${h.hour} requests in the last hour failed${h.lastError ? ` (last: ${h.lastError.text})` : ''}.`, 'If it keeps failing, read that source another way or less often.');
      else if (h.hour >= 3 && h.avg > 5000) add('info', `${h.host} is slow`, `It took ${(h.avg / 1000).toFixed(1)} s on average over ${h.hour} requests in the last hour.`, 'Cache its answers longer.');
    }
    // Memory.
    if (now && now.rss > 700) add('warn', 'Vault OS uses a lot of memory', `${now.rss} MB now.`, 'Look for caches that keep growing.');
    const sixAgo = this.minutes.find((m) => m.at >= Date.now() - 6 * 3600e3);
    if (now && sixAgo && now.rss > sixAgo.rss * 1.5 && now.rss - sixAgo.rss > 150) add('warn', 'Memory keeps growing', `From ${sixAgo.rss} MB six hours ago to ${now.rss} MB.`, 'A cache or a list is probably never trimmed.');
    // The window froze.
    const lt = this.client ? this.client.longTasks.filter((t) => Date.now() - t.at < 10 * 60e3) : [];
    if (lt.length >= 3) {
      const total = lt.reduce((t, x) => t + x.ms, 0);
      const longest = lt.reduce((m, x) => (x.ms > m.ms ? x : m));
      add('info', `The window froze ${lt.length} times in 10 minutes`, `${(total / 1000).toFixed(1)} s in all; the longest ${Math.round(longest.ms)} ms, with ${longest.apps.join(', ') || 'no window'} open.`, 'Draw less at once in those windows, or draw it in steps.');
    }
    // Slow answers to the window.
    for (const [route, r] of this.routes) {
      if (r.n >= 3 && r.ms / r.n > 1500) add('info', `${route} answers slowly`, `${Math.round(r.ms / r.n)} ms on average over ${r.n} requests (slowest ${Math.round(r.max)} ms).`, 'Prepare the answer in advance or cache it.');
    }
    // Background work that failed.
    for (const [name, s] of Object.entries(this.opsStats)) {
      if (s.errors && s.lastError && Date.now() - (s.lastAt || 0) < 6 * 3600e3) add('info', `${name} failed`, `${s.errors} of ${s.n} runs failed; last: ${s.lastError}`, null);
    }
    // The computer.
    const freeMB = os.freemem() / MB;
    const totalMB = os.totalmem() / MB;
    if (freeMB / totalMB < 0.12) {
      const big = this.pc && this.pc.mem ? this.pc.mem.slice(0, 3).map((p) => `${p.name} ${(p.mb / 1024).toFixed(1)} GB`).join(', ') : null;
      add('info', 'Your computer is short of memory', `${(freeMB / 1024).toFixed(1)} of ${(totalMB / 1024).toFixed(0)} GB free${big ? `; the biggest users: ${big}` : ''}. Vault OS uses ${now ? now.rss : '?'} MB.`, 'Vault OS keeps its memory small on purpose; closing browser tabs frees the most.');
    }
    // What used the most processor time today, so it can be made lighter.
    const by = this.cpuBy().today;
    const heavy = by.rows.find((r) => !/^other server work/.test(r.name));
    if (heavy && by.total > 120 && heavy.share >= 0.4) {
      add('info', `${heavy.name} used the most processor time today`,
        `${Math.round(heavy.sec / 60)} min of one thread, ${Math.round(heavy.share * 100)}% of all Vault OS used today (${Math.round(by.total / 60)} min).`,
        /learning/.test(heavy.name) ? 'It runs once a day in worker threads; fewer threads (a smaller share in Settings) spreads it out.'
          : /Claude/.test(heavy.name) ? 'Claude sessions are the terminal, the advisor and the agents; scheduled agents can run less often.'
            : 'Cache more of its work, or run it less often.');
    }
    // Memory the server holds.
    const heapMB = process.memoryUsage().heapUsed / MB;
    if (heapMB > 300 && extra.memoryHolders && extra.memoryHolders.length) {
      const top = extra.memoryHolders[0];
      add('info', `The server holds ${Math.round(heapMB)} MB of data in memory`, `The most: ${extra.memoryHolders.slice(0, 3).map((x) => x.text).join('; ')}.`, top.action || null);
    }
    for (const f of extra.findings || []) out.push(f);
    const order = { warn: 0, info: 1, ok: 2 };
    return out.sort((a, b) => order[a.level] - order[b.level]);
  }

  view(extra = {}) {
    const now = this.now();
    const routes = [...this.routes].map(([route, r]) => ({ route, n: r.n, avg: Math.round(r.ms / r.n), max: Math.round(r.max), slow: r.slow, errors: r.errors })).sort((a, b) => b.avg * b.n - a.avg * a.n).slice(0, 14);
    const ops = Object.entries(this.opsStats).map(([name, s]) => ({ name, n: s.n, avg: Math.round(s.ms / s.n), max: s.max, lastMs: s.lastMs, lastAt: s.lastAt, errors: s.errors, lastError: s.lastError || null })).sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    let dataBytes = 0;
    try { dataBytes = dirSize(this.dataDir); } catch { /* skip */ }
    return {
      at: Date.now(),
      since: this.started,
      cores: this.cores,
      cpuModel: this.cpuModel,
      totalMB: Math.round(os.totalmem() / MB),
      now,
      live: this.live.slice(-240),
      day: this.minutes,
      hours: this.hours,
      cpuBy: this.cpuBy(),
      active: [...this.active.values()].map((a) => ({ name: a.name, since: a.since })),
      ops,
      hosts: this.hostView(),
      routes,
      stalls: this.stalls.slice(-10).reverse(),
      client: this.client ? { ...this.client, longTasks: this.client.longTasks.slice(-20) } : null,
      pc: this.pc && Date.now() - this.pc.at < 30e3 ? this.pc : null,
      gpu: this.gpu,
      watching: Date.now() < this.watchUntil,
      dataMB: Math.round(dataBytes / MB),
      edgeMB: sizeCache.edge ? Math.round(sizeCache.edge / MB) : null,
      findings: this.findings(extra),
      ...extra.view,
    };
  }
}

const r1 = (x) => Math.round(x * 10) / 10;

let sizeCache = { at: 0, v: 0 };
// Bytes of Vault OS's own data, without the window's Edge profile (data/edge-profile,
// Edge's own caches), which is counted apart in sizeCache.edge.
function dirSize(dir) {
  if (Date.now() - sizeCache.at < 10 * 60e3) return sizeCache.v;
  const walk = (d, skip) => {
    let total = 0;
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return 0; } // locked or gone
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (skip && e.name === skip) continue;
      if (e.isDirectory()) total += walk(p); else { try { total += fs.statSync(p).size; } catch { /* gone */ } }
    }
    return total;
  };
  const total = walk(dir, 'edge-profile');
  sizeCache = { at: Date.now(), v: total, edge: walk(path.join(dir, 'edge-profile')) };
  return total;
}

module.exports = { Monitor };
