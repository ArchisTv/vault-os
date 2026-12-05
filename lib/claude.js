'use strict';
// Runs the Claude Code CLI that is already installed and signed in on this machine.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function claudeBin() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const local = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  return fs.existsSync(local) ? local : 'claude';
}

// Stops a child and everything it started (shells, MCP servers).
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {});
  } else {
    child.kill('SIGTERM');
  }
}

// A short label for a tool call, shown in the terminal and agent logs.
function describeTool(name, input = {}) {
  const base = (p) => String(p || '').split(/[\\/]/).pop();
  switch (name) {
    case 'Read': case 'Write': case 'Edit': case 'NotebookEdit': return base(input.file_path || input.notebook_path);
    case 'Glob': case 'Grep': return String(input.pattern || '');
    case 'Bash': case 'PowerShell': return String(input.command || '').split('\n')[0].slice(0, 90);
    case 'WebSearch': return String(input.query || '');
    case 'WebFetch': return String(input.url || '');
    case 'Agent': case 'Task': return String(input.description || '');
    case 'Skill': return String(input.skill || '');
    default: return '';
  }
}

// One question, one answer, no tools, no saved session. Resolves with the CLI's JSON result.
function runOnce(prompt, { model, timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'json', '--strict-mcp-config', '--tools', '', '--no-session-persistence'];
    if (model) args.push('--model', model);
    let child;
    try {
      child = spawn(claudeBin(), args, { cwd: os.tmpdir(), windowsHide: true, env: { ...process.env, NO_COLOR: '1' } });
    } catch (e) {
      reject(e);
      return;
    }
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error(`Claude did not answer within ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const last = out.trim().split(/\r?\n/).pop() || '';
      let result;
      try { result = JSON.parse(last); } catch {
        reject(new Error(`${(err || out || 'no output').trim().slice(-400)} (exit code ${code})`));
        return;
      }
      if (result.is_error) reject(new Error(String(result.result || result.subtype || 'Claude returned an error')));
      else resolve(result);
    });
    child.stdin.end(prompt);
  });
}

// A working session that streams events (text, tool use, result) as they happen.
// Returns the child at once and a promise of { code, stderr, result } for when it ends.
function streamClaude({ args = [], cwd, input = '', onEvent = () => {} }) {
  const full = ['-p', '--output-format', 'stream-json', '--verbose', ...args];
  let child = null;
  const done = new Promise((resolve) => {
    try {
      child = spawn(claudeBin(), full, { cwd, windowsHide: true, env: { ...process.env, NO_COLOR: '1' } });
    } catch (e) {
      resolve({ code: -1, stderr: e.message, result: null });
      return;
    }
    let buf = '';
    let err = '';
    let result = null;
    const handle = (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === 'result') result = ev;
      try { onEvent(ev); } catch { /* a listener error must not stop the stream */ }
    };
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) handle(line);
      }
    });
    child.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', (e) => { err += e.message; });
    child.on('close', (code) => {
      if (buf.trim()) handle(buf.trim());
      resolve({ code, stderr: err, result });
    });
    child.stdin.end(input);
  });
  return { child, done };
}

module.exports = { claudeBin, killTree, runOnce, streamClaude, describeTool };
