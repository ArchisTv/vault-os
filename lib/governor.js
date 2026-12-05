'use strict';
// The governor: keeps Vault OS within its share of the computer (Settings →
// "How much of this computer it may use", 20% unless changed).
//
// What counts as Vault OS: the server process with its worker threads (the
// learner), and every program it started — the Claude Code sessions of the
// terminal, the advisor and the agents, and the monitor's own samplers. The
// window runs in Edge with its own profile (data/edge-profile, see launch.ps1),
// so its processes are found by that folder in their command line and their
// processor, memory and graphics use is counted whole. A window opened any other
// way (a plain tab) only reports its script memory. The local AI (Ollama and its
// model runner, llama-server) is counted by process name, whoever started it, and
// set to below-normal priority; the probe runs every 30 s while it is loaded.
//
// Measured:
//   - the server's processor share and memory every 5 seconds (monitor.js);
//   - the programs it started, and the graphics card time of all of it (Windows
//     "GPU Engine" counters), with one short PowerShell probe every 5 minutes —
//     every minute while the Monitor is open or Claude is working.
// Enforced, when the last minute's average is over the share:
//   - the market news search waits, the news refresh and the market signals are
//     put off (at most four times in a row, so nothing goes stale for long), and
//     scheduled agents and the learner wait;
//   - the learner uses at most the share of the processor threads (learn.js);
//   - one Claude agent at a time (agents.js);
//   - the server runs at below-normal priority, so whatever you are doing comes first.
// Also polite: when the whole computer is over 90% busy, background work waits too.

const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const MB = 1024 * 1024;

// The window's own Edge profile (launch.ps1): its processes carry this folder in their command line.
const EDGE_PROFILE = path.join(__dirname, '..', 'data', 'edge-profile');

const PROBE = (root, profile = EDGE_PROFILE) => String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$root = ${Number(root)}
$prof = '${String(profile).replace(/'/g, "''")}'
$me = $PID
$cores = [Environment]::ProcessorCount
function Snap { $h = @{}; foreach ($p in (Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,WorkingSetSize,KernelModeTime,UserModeTime,CreationDate)) { $h[[int]$p.ProcessId] = $p }; return $h }
function Tree($h) {
  $kids = @{}
  foreach ($p in $h.Values) { $pp = [int]$p.ParentProcessId; if (-not $kids.ContainsKey($pp)) { $kids[$pp] = New-Object System.Collections.ArrayList }; [void]$kids[$pp].Add([int]$p.ProcessId) }
  $out = New-Object System.Collections.ArrayList
  $q = New-Object System.Collections.Queue
  $q.Enqueue($root)
  while ($q.Count) {
    $x = $q.Dequeue()
    if (-not $kids.ContainsKey($x)) { continue }
    foreach ($c in $kids[$x]) {
      if ($c -eq $me -or $out.Contains($c)) { continue }
      # A reused process id is not a child: a child starts after its parent.
      if ($h[$c].CreationDate -lt $h[$x].CreationDate) { continue }
      [void]$out.Add($c); $q.Enqueue($c)
    }
  }
  return $out
}
$t0 = [DateTime]::UtcNow
$a = Snap
$gpu = @{}
$all = @{}
# The GPU Engine counters through CIM: about half the processor time of Get-Counter,
# and the class name is the same on a Windows in any language (counter paths are translated).
foreach ($s in (Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -Property Name,UtilizationPercentage)) {
  if ($s.Name -match '^pid_(\d+)_.*engtype_(.+)$') {
    $id = [int]$matches[1]; $eng = $matches[2]; $v = [double]$s.UtilizationPercentage
    if (-not $gpu.ContainsKey($id)) { $gpu[$id] = @{} }
    $gpu[$id][$eng] = [double]$gpu[$id][$eng] + $v
    $all[$eng] = [double]$all[$eng] + $v
  }
}
# Keeps the processor-time window between the two snapshots near a second (it costs no processor time).
$rest = 1000 - ([DateTime]::UtcNow - $t0).TotalMilliseconds
if ($rest -gt 0) { Start-Sleep -Milliseconds ([int]$rest) }
$b = Snap
$dt = ([DateTime]::UtcNow - $t0).TotalSeconds
$tree = Tree $b
# The local AI (Ollama and its model runner), counted by name whoever started it: the
# tray app or a hand-started "ollama serve" is not a child of the server.
$aiRe = '^(ollama|ollama app|llama-server|ollama_llama_server).exe$'
$ai = New-Object System.Collections.ArrayList
foreach ($p in $b.Values) { if ($p.Name -match $aiRe) { [void]$ai.Add([int]$p.ProcessId) } }
$plain = @($tree | Where-Object { -not $ai.Contains($_) })
$aiCpu = 0; $aiMB = 0
foreach ($id in $ai) {
  $p = $b[$id]
  $aiMB += [double]$p.WorkingSetSize / 1MB
  if ($a.ContainsKey($id)) { $aiCpu += (([double]$p.KernelModeTime + [double]$p.UserModeTime) - ([double]$a[$id].KernelModeTime + [double]$a[$id].UserModeTime)) / 1e7 }
}
$kids = foreach ($id in $plain) {
  $p = $b[$id]
  $cpu = 0
  if ($a.ContainsKey($id)) { $cpu = (([double]$p.KernelModeTime + [double]$p.UserModeTime) - ([double]$a[$id].KernelModeTime + [double]$a[$id].UserModeTime)) / 1e7 }
  [pscustomobject]@{ pid = $id; name = ($p.Name -replace '\.exe$',''); mb = [math]::Round([double]$p.WorkingSetSize / 1MB); cpu = [math]::Round(100 * $cpu / ($dt * $cores), 2) }
}
# The window: Edge processes started with Vault OS's own profile.
$win = New-Object System.Collections.ArrayList
foreach ($e in (Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -Property ProcessId,CommandLine)) {
  if ($e.CommandLine -and $e.CommandLine.IndexOf($prof, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $b.ContainsKey([int]$e.ProcessId)) { [void]$win.Add([int]$e.ProcessId) }
}
$winCpu = 0; $winMB = 0
foreach ($id in $win) {
  $p = $b[$id]
  $winMB += [double]$p.WorkingSetSize / 1MB
  if ($a.ContainsKey($id)) { $winCpu += (([double]$p.KernelModeTime + [double]$p.UserModeTime) - ([double]$a[$id].KernelModeTime + [double]$a[$id].UserModeTime)) / 1e7 }
}
function GpuOf($ids) { $e = @{}; foreach ($id in $ids) { if ($gpu.ContainsKey($id)) { foreach ($k in $gpu[$id].Keys) { $e[$k] = [double]$e[$k] + $gpu[$id][$k] } } }; $m = 0; foreach ($v in $e.Values) { if ($v -gt $m) { $m = $v } }; return [math]::Round($m, 2) }
$allMax = 0; foreach ($v in $all.Values) { if ($v -gt $allMax) { $allMax = $v } }
$self = [Diagnostics.Process]::GetCurrentProcess()
[pscustomobject]@{
  kids = @($kids)
  gpuSelf = (GpuOf @($root))
  gpuKids = (GpuOf $plain)
  aiN = $ai.Count
  aiPids = @($ai)
  aiCpu = [math]::Round(100 * $aiCpu / ($dt * $cores), 2)
  aiMB = [math]::Round($aiMB)
  gpuAi = (GpuOf @($ai))
  gpuAll = [math]::Round([math]::Min(100, $allMax), 2)
  winN = $win.Count
  winCpu = [math]::Round(100 * $winCpu / ($dt * $cores), 2)
  winMB = [math]::Round($winMB)
  gpuWin = (GpuOf @($win))
  probeCpuMs = [math]::Round($self.TotalProcessorTime.TotalMilliseconds)
  probeMB = [math]::Round($self.WorkingSet64 / 1MB)
} | ConvertTo-Json -Compress -Depth 4
`;

class Governor {
  // monitor: Monitor; settings: Settings; claudeBusy() → true while a Claude session works.
  constructor({ monitor, settings, log, claudeBusy = () => false, aiActive = () => false }) {
    this.aiActive = aiActive; // true while the local AI is loaded or working: probe every 30 s
    this.demoted = new Set(); // Ollama process ids already set to below-normal priority
    this.monitor = monitor;
    this.settings = settings;
    this.log = log;
    this.claudeBusy = claudeBusy;
    this.cores = os.cpus().length;
    this.totalMB = os.totalmem() / MB;
    this.tree = null; // the last probe
    this.probing = false;
    this.lastProbe = 0;
    this.deferred = {}; // work → { n, streak, lastAt, ranOver }
    this.overSince = null;
    this.events = []; // level changes, newest last
    this.levelNow = 'ok';
    this.priority = null;
    try {
      os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL);
      this.priority = 'below normal';
    } catch (e) { this.priority = `normal (could not lower it: ${e.message})`; }
    monitor.extra = () => this.sampleExtra();
    setInterval(() => this.tick(), 15e3).unref();
    setTimeout(() => this.probe(), 20e3).unref();
  }

  budget() { const b = Number(this.settings.values.budget); return Number.isFinite(b) ? Math.max(5, Math.min(50, b)) : 20; }

  // ---- measuring ---------------------------------------------------------------------------

  tick() {
    const watched = Date.now() < this.monitor.watchUntil;
    let ai = false;
    try { ai = this.aiActive(); } catch { /* not ready */ }
    const every = ai ? 30e3 : watched || this.claudeBusy() ? 60e3 : 5 * 60e3;
    if (!this.probing && Date.now() - this.lastProbe >= every) this.probe();
    const u = this.usage();
    if (u.level !== this.levelNow) {
      this.events.push({ at: Date.now(), from: this.levelNow, to: u.level, cpu: u.cpu, ramPct: u.ramPct, gpu: u.gpu, top: u.top });
      if (this.events.length > 100) this.events.shift();
      if (u.level === 'over') this.log(`governor: over the ${this.budget()}% share — processor ${u.cpu.toFixed(1)}%, memory ${u.ramPct.toFixed(1)}%${u.gpu !== null ? `, graphics ${u.gpu.toFixed(1)}%` : ''}; background work waits`);
      this.levelNow = u.level;
      this.overSince = u.level === 'over' ? Date.now() : null;
    }
  }

  probe() {
    if (process.platform !== 'win32' || this.probing) return;
    this.probing = true;
    this.lastProbe = Date.now();
    const t0 = Date.now();
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    let out = '';
    let child;
    try {
      // -EncodedCommand: "-Command -" runs stdin line by line and breaks multi-line blocks.
      child = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(PROBE(process.pid), 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) { this.probing = false; this.log(`governor: probe could not start: ${e.message}`); return; }
    const kill = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 30e3);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.on('error', () => { clearTimeout(kill); this.probing = false; });
    child.on('exit', () => {
      clearTimeout(kill);
      this.probing = false;
      const line = out.trim().split('\n').reverse().find((l) => l.trim().startsWith('{'));
      if (!line) return;
      try {
        const v = JSON.parse(line);
        const kids = [].concat(v.kids || []).filter((k) => k && k.pid);
        const prev = this.tree;
        this.tree = {
          at: Date.now(),
          ms: Date.now() - t0,
          kids,
          kidsCpu: kids.reduce((t, k) => t + (Number(k.cpu) || 0), 0),
          kidsMB: kids.reduce((t, k) => t + (Number(k.mb) || 0), 0),
          gpuSelf: Number(v.gpuSelf) || 0,
          gpuKids: Number(v.gpuKids) || 0,
          gpuAll: Number.isFinite(Number(v.gpuAll)) ? Number(v.gpuAll) : null,
          // The window, when it runs in its own Edge profile (null: no such window open).
          // The local AI's processes (Ollama), wherever they came from.
          ai: Number(v.aiN) > 0 ? { n: Number(v.aiN), cpu: Number(v.aiCpu) || 0, mb: Number(v.aiMB) || 0, gpu: Number(v.gpuAi) || 0 } : null,
          win: Number(v.winN) > 0 ? { n: Number(v.winN), cpu: Number(v.winCpu) || 0, mb: Number(v.winMB) || 0, gpu: Number(v.gpuWin) || 0 } : null,
          probeCpuMs: Number(v.probeCpuMs) || null,
          probeMB: Number(v.probeMB) || null,
        };
        // Whoever started Ollama, it runs below normal priority, so the owner's own programs come first.
        for (const id of [].concat(v.aiPids || [])) {
          if (!id || this.demoted.has(id)) continue;
          try { os.setPriority(Number(id), os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* gone, or not ours */ }
          this.demoted.add(id);
          if (this.demoted.size > 200) this.demoted.delete(this.demoted.values().next().value);
        }
        // The programs it started: their processor time since the last probe goes to the monitor's "what uses the most".
        const span = prev ? Math.min(600, (this.tree.at - prev.at) / 1000) : 60;
        const byName = {};
        for (const k of kids) {
          const label = /^(node|claude)$/i.test(k.name) ? 'Claude Code sessions' : /^(powershell|conhost|nvidia-smi)$/i.test(k.name) ? 'monitor samplers' : k.name;
          byName[label] = (byName[label] || 0) + ((Number(k.cpu) || 0) / 100) * this.cores * span;
        }
        if (this.tree.ai) byName['local AI (Ollama)'] = (byName['local AI (Ollama)'] || 0) + (this.tree.ai.cpu / 100) * this.cores * span;
        if (this.tree.win) byName['window (Edge)'] = (byName['window (Edge)'] || 0) + (this.tree.win.cpu / 100) * this.cores * span;
        if (this.tree.probeCpuMs) byName['resource probe'] = (byName['resource probe'] || 0) + this.tree.probeCpuMs / 1000;
        for (const [name, sec] of Object.entries(byName)) this.monitor.addCpu(name, sec);
      } catch { /* a broken line: next time */ }
    });
  }

  // What the monitor stores with each sample.
  sampleExtra() {
    const t = this.fresh();
    const w = t && t.win;
    const a = t && t.ai;
    return { kids: t ? Math.round((t.kidsCpu + (w ? w.cpu : 0) + (a ? a.cpu : 0)) * 10) / 10 : null, kidsMB: t ? t.kidsMB + (w ? w.mb : 0) + (a ? a.mb : 0) : null, vgpu: t ? Math.round((t.gpuSelf + t.gpuKids + (w ? w.gpu : 0) + (a ? a.gpu : 0)) * 10) / 10 : null, ai: a ? Math.round(a.cpu * 10) / 10 : null, aiMB: a ? a.mb : null, lvl: this.levelNow === 'over' ? 2 : this.levelNow === 'near' ? 1 : 0 };
  }

  fresh() { return this.tree && Date.now() - this.tree.at < 11 * 60e3 ? this.tree : null; }

  // The last minute: Vault OS's processor share (server + programs it started),
  // memory and graphics share, each against the budget.
  usage() {
    const live = this.monitor.live.slice(-12);
    const self = live.length ? live.reduce((t, s) => t + s.cpu, 0) / live.length : 0;
    const pc = live.filter((s) => s.pcCpu !== null);
    const pcCpu = pc.length ? pc.reduce((t, s) => t + s.pcCpu, 0) / pc.length : null;
    const t = this.fresh();
    const now = this.monitor.now() || {};
    const client = this.monitor.client && Date.now() - this.monitor.client.at < 120e3 ? this.monitor.client : null;
    const w = t && t.win; // the window in its own Edge profile, measured whole
    const ai = t && t.ai; // the local AI, measured whole
    const cpu = self + (t ? t.kidsCpu : 0) + (w ? w.cpu : 0) + (ai ? ai.cpu : 0);
    // With its own profile the window's whole memory is counted; otherwise only its script memory.
    const winMB = w ? w.mb : client && client.heapMB ? client.heapMB : 0;
    const ramMB = (now.rss || 0) + (t ? t.kidsMB : 0) + winMB + (ai ? ai.mb : 0);
    const ramPct = (ramMB / this.totalMB) * 100;
    const gpu = t ? t.gpuSelf + t.gpuKids + (w ? w.gpu : 0) + (ai ? ai.gpu : 0) : null;
    const b = this.budget();
    const lvl = (v) => (v === null ? 'ok' : v > b ? 'over' : v > b * 0.8 ? 'near' : 'ok');
    const levels = { cpu: lvl(cpu), ram: lvl(ramPct), gpu: lvl(gpu) };
    const order = { ok: 0, near: 1, over: 2 };
    const level = Object.values(levels).reduce((m, l) => (order[l] > order[m] ? l : m), 'ok');
    const top = Object.entries({ processor: cpu / b, memory: ramPct / b, graphics: gpu === null ? 0 : gpu / b }).sort((x, y) => y[1] - x[1])[0][0];
    return {
      budget: b,
      cpu,
      cpuSelf: self,
      cpuKids: t ? t.kidsCpu : null,
      ramMB: Math.round(ramMB),
      ramPct,
      rssMB: now.rss || 0,
      kidsMB: t ? t.kidsMB : null,
      windowMB: winMB ? Math.round(winMB) : null,
      windowOwn: Boolean(w),
      cpuWindow: w ? w.cpu : null,
      gpuWindow: w ? w.gpu : null,
      ai: ai ? { n: ai.n, cpu: ai.cpu, mb: ai.mb, gpu: ai.gpu, at: t.at } : null,
      gpu,
      gpuAll: t ? t.gpuAll : null,
      pcCpu,
      pcBusy: pcCpu !== null && pcCpu > 90,
      levels,
      level,
      top,
    };
  }

  // ---- enforcing -----------------------------------------------------------------------------

  // May background work `name` start now? maxDefer: after that many waits in a row it runs anyway.
  allow(name, { maxDefer = Infinity } = {}) {
    const u = this.usage();
    const d = this.deferred[name] || (this.deferred[name] = { n: 0, streak: 0, lastAt: null, ranOver: 0 });
    if (u.level !== 'over' && !u.pcBusy) { d.streak = 0; return true; }
    if (d.streak >= maxDefer) { d.streak = 0; d.ranOver++; return true; }
    d.n++;
    d.streak++;
    d.lastAt = Date.now();
    return false;
  }

  // The learner's "wait while busy": also waits while Vault OS is over its share.
  over() { const u = this.usage(); return u.level === 'over' || u.pcBusy; }

  view() {
    const u = this.usage();
    const t = this.tree;
    return {
      ...u,
      priority: this.priority,
      cores: this.cores,
      totalMB: Math.round(this.totalMB),
      learnerThreads: Math.max(1, Math.min(this.cores - 1, Math.round((this.cores * u.budget) / 100))),
      probe: t ? { at: t.at, ms: t.ms, cpuMs: t.probeCpuMs, mb: t.probeMB, kids: [...t.kids].sort((a, b) => b.mb - a.mb).slice(0, 10), gpuAll: t.gpuAll } : null,
      deferred: Object.entries(this.deferred).map(([name, d]) => ({ name, ...d })).filter((d) => d.n || d.ranOver),
      events: this.events.slice(-12).reverse(),
      gpuNote: t && t.win
        ? `Graphics: Windows GPU Engine counters for the server, the programs it started, the local AI and the window (${t.win.n} Edge processes of its own profile).`
        : 'Graphics: Windows GPU Engine counters for the server and the programs it started. No window in its own Edge profile is open, so the window is not counted — open Vault OS from its shortcut.',
    };
  }
}

module.exports = { Governor, PROBE };
