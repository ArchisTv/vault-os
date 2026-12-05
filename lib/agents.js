'use strict';
// Agents: jobs that keep data fresh (no Claude needed) and Claude agents that
// research, improve the vault and rate news. Each has a state, a log, a last
// result and an optional schedule that runs only while Vault OS is open.

const path = require('path');
const { streamClaude, killTree, describeTool } = require('./claude');
const { readJson, writeJson } = require('./fetchutil');

class Agents {
  constructor({ vaultDir, dataDir, log, broadcast, jobs, gate = null }) {
    this.gate = gate; // (job) → may a scheduled run start now?
    this.vaultDir = vaultDir;
    this.log = log;
    this.broadcast = broadcast;
    this.file = path.join(dataDir, 'agents.json');
    const saved = readJson(this.file, {});
    this.jobs = jobs.map((j) => {
      const s = saved[j.id] || {};
      return {
        ...j,
        state: 'idle',
        lastRun: s.lastRun || null,
        lastResult: s.lastResult || '',
        lastError: s.lastError || '',
        durationMs: s.durationMs || null,
        schedule: { enabled: false, everyHours: 24, ...(j.schedule || {}), ...(s.schedule || {}) },
        lines: [],
        child: null,
      };
    });
    setInterval(() => this.tick(), 60e3).unref();
  }

  save() {
    const out = {};
    for (const j of this.jobs) out[j.id] = { lastRun: j.lastRun, lastResult: j.lastResult, lastError: j.lastError, durationMs: j.durationMs, schedule: j.schedule };
    try { writeJson(this.file, out); } catch (e) { this.log(`agents: could not save state: ${e.message}`); }
  }

  view() {
    return this.jobs.map((j) => ({
      id: j.id,
      name: j.name,
      role: j.role,
      does: j.does,
      claude: Boolean(j.agent || j.usesClaude),
      input: j.input || null,
      state: j.state,
      startedAt: j.startedAt || null,
      // Work done outside the agent (the automatic news refresh, the first data download) counts as a run.
      lastRun: Math.max(j.lastRun || 0, (j.since && j.since()) || 0) || null,
      lastResult: j.lastResult,
      lastError: j.lastError,
      durationMs: j.durationMs,
      schedule: j.schedule,
      canSchedule: j.canSchedule !== false,
      waiting: j.waiting || null,
      nextAt: j.schedule.enabled && j.canSchedule !== false ? Math.max(j.lastRun || 0, (j.since && j.since()) || 0) + j.schedule.everyHours * 3600e3 : null,
      lines: j.lines.slice(-60),
    }));
  }

  get busy() { return this.jobs.some((j) => j.state === 'running' && (j.agent || j.usesClaude)); }

  changed() { this.broadcast('agents', { at: Date.now() }); }

  line(job, text) {
    job.lines.push({ at: Date.now(), text: String(text).slice(0, 400) });
    if (job.lines.length > 200) job.lines.splice(0, job.lines.length - 200);
    this.changed();
  }

  run(id, input = '') {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) throw new Error('No such agent.');
    if (job.state === 'running') throw new Error(`${job.name} is already running.`);
    job.state = 'running';
    job.startedAt = Date.now();
    job.lines = [];
    job.lastError = '';
    this.changed();
    const started = Date.now();
    const finish = (result, error) => {
      job.state = error ? 'failed' : 'idle';
      job.lastRun = Date.now();
      job.durationMs = Date.now() - started;
      job.lastResult = String(result || '').trim().slice(0, 2000);
      job.lastError = error ? String(error).slice(0, 600) : '';
      job.child = null;
      this.save();
      this.changed();
      this.broadcast('toast', {
        kind: error ? 'error' : 'done',
        title: error ? `${job.name} failed` : `${job.name} finished`,
        body: error ? job.lastError : job.lastResult.split('\n').find((l) => l.trim()) || 'Done.',
        app: 'agents',
      });
    };
    if (job.agent) {
      const prompt = job.prompt(String(input || '').trim());
      const { child, done } = streamClaude({
        args: ['--agent', job.agent, '--permission-mode', 'acceptEdits', '--strict-mcp-config'],
        cwd: this.vaultDir,
        input: prompt,
        onEvent: (ev) => {
          if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
            for (const c of ev.message.content) {
              if (c.type === 'tool_use') this.line(job, `${c.name} ${describeTool(c.name, c.input)}`.trim());
              if (c.type === 'text' && c.text.trim()) this.line(job, c.text.trim().split('\n')[0]);
            }
          }
        },
      });
      job.child = child;
      done.then(({ code, stderr, result }) => {
        if (job.stopped) { job.stopped = false; finish('', 'Stopped.'); return; }
        if (result && !result.is_error) finish(result.result, null);
        else finish('', (result && result.result) || stderr.trim().split('\n').slice(-2).join(' ') || `Claude Code stopped (exit code ${code}).`);
      });
    } else {
      Promise.resolve()
        .then(() => job.run({ input, line: (t) => this.line(job, t) }))
        .then((r) => finish(r || 'Done.', null), (e) => finish('', e.message || String(e)));
    }
    return true;
  }

  stop(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || job.state !== 'running' || !job.child) return false;
    job.stopped = true;
    killTree(job.child);
    return true;
  }

  setSchedule(id, { enabled, everyHours }) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || job.canSchedule === false) throw new Error('That agent has no schedule.');
    job.schedule.enabled = Boolean(enabled);
    const h = Number(everyHours);
    if (Number.isFinite(h) && h >= 1 && h <= 24 * 30) job.schedule.everyHours = h;
    this.save();
    this.changed();
  }

  tick() {
    for (const j of this.jobs) {
      if (!j.schedule.enabled || j.state === 'running') continue;
      const last = Math.max(j.lastRun || 0, (j.since && j.since()) || 0);
      const due = !last || Date.now() - last >= j.schedule.everyHours * 3600e3;
      // One Claude agent at a time, so scheduled runs never pile up.
      if (due && !((j.agent || j.usesClaude) && this.busy)) {
        // Vault OS over its share of the computer: scheduled runs wait (governor.js). A button press never waits.
        if (this.gate && !this.gate(j)) { j.waiting = Date.now(); continue; }
        j.waiting = null;
        try { this.run(j.id, j.scheduledInput || ''); } catch (e) { this.log(`agents: scheduled run of ${j.id} failed: ${e.message}`); }
        return; // at most one scheduled start a minute
      }
    }
  }
}

module.exports = { Agents };
