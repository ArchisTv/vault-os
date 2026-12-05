'use strict';
// A conversation with Claude Code inside the vault: the terminal, and the
// advisor (which runs as the business-advisor agent and can be given the place
// or business the owner picked). Each message streams back text and tool use;
// the conversation continues across messages.

const fs = require('fs');
const { writeJson } = require('./fetchutil'); // through a temporary file: a crash never leaves half a file
const { streamClaude, killTree, describeTool } = require('./claude');

class Chat {
  constructor({ name = 'terminal', vaultDir, stateFile, config, log, agent = '', system = '' }) {
    this.name = name;
    this.vaultDir = vaultDir;
    this.stateFile = stateFile;
    this.cfg = config.chat || {};
    this.log = log;
    this.agent = agent;
    this.system = system;
    this.proc = null;
    try { this.state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { this.state = {}; }
  }

  save() {
    try { writeJson(this.stateFile, this.state); } catch (e) { this.log(`could not save ${this.name} state: ${e.message}`); }
  }

  get busy() { return Boolean(this.proc); }

  info() {
    return { busy: this.busy, session: this.state.sessionId || null, model: this.state.model || this.cfg.model || 'default', context: this.state.context || null };
  }

  reset() { this.state.sessionId = null; this.state.context = null; this.save(); }

  setModel(model) { this.state.model = model || ''; this.save(); }

  stop() {
    if (!this.proc) return;
    this.stopRequested = true;
    killTree(this.proc);
  }

  // Remembers which place or business the conversation was last told about,
  // so its numbers are sent once, not with every message.
  needsContext(key) { return key && key !== this.state.context; }

  markContext(key) { this.state.context = key; this.save(); }

  // send(event) is called for every event; resolves when Claude has finished.
  run(message, send, retried = false) {
    return new Promise((resolve) => {
      const resumed = Boolean(this.state.sessionId);
      const args = ['--include-partial-messages', '--permission-mode', this.cfg.permissionMode || 'acceptEdits', '--strict-mcp-config'];
      if (this.system) args.push('--append-system-prompt', this.system);
      if (this.agent) args.push('--agent', this.agent);
      const model = this.state.model || this.cfg.model;
      if (model) args.push('--model', model);
      if (resumed) args.push('--resume', this.state.sessionId);

      const started = Date.now();
      let streamed = false;
      let finished = false;
      const { child, done } = streamClaude({
        args,
        cwd: this.vaultDir,
        input: message,
        onEvent: (ev) => {
          if (ev.session_id && ev.session_id !== this.state.sessionId) { this.state.sessionId = ev.session_id; this.save(); }
          if (ev.type === 'stream_event' && ev.event) {
            const e = ev.event;
            if (e.type === 'message_start') { streamed = false; send({ t: 'break' }); }
            if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta') {
              streamed = true;
              send({ t: 'text', v: e.delta.text });
            }
          } else if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
            for (const c of ev.message.content) {
              if (c.type === 'text' && !streamed && c.text) send({ t: 'text', v: c.text });
              if (c.type === 'tool_use') send({ t: 'tool', name: c.name, detail: describeTool(c.name, c.input) });
            }
          } else if (ev.type === 'result') {
            finished = true;
            send({ t: 'done', ms: ev.duration_ms || Date.now() - started, error: ev.is_error ? String(ev.result || ev.subtype || 'error') : null });
          }
        },
      });
      if (!child) {
        done.then(({ stderr }) => { send({ t: 'error', v: `Could not start Claude Code: ${stderr}` }); resolve(); });
        return;
      }
      this.proc = child;
      done.then(({ code, stderr }) => {
        this.proc = null;
        if (this.stopRequested) {
          this.stopRequested = false;
          if (!finished) send({ t: 'stopped', v: 'Stopped.' });
          resolve();
          return;
        }
        if (finished) { resolve(); return; }
        if (resumed && !retried && /no conversation found|session/i.test(stderr)) {
          this.log(`${this.name}: could not resume ${this.state.sessionId}, starting a new conversation`);
          this.reset();
          send({ t: 'note', v: 'The earlier conversation could not be resumed, so a new one was started.' });
          this.run(message, send, true).then(resolve);
          return;
        }
        const reason = stderr.trim() ? stderr.trim().split(/\r?\n/).slice(-3).join(' ') : `Claude Code stopped (exit code ${code}).`;
        send({ t: 'error', v: reason });
        resolve();
      });
    });
  }
}

module.exports = { Chat };
