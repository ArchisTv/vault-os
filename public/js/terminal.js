// Terminal: talk to Claude Code, which works inside the vault under its rules.

import { h, post, getJson, token } from './util.js';

const HELP = [
  'Tell Claude what to do in plain words, for example:',
  '  research packaging import from China',
  '  health check',
  '  new business: a small bakery in Valmiera',
  '',
  'Commands:',
  '  /new           start a new conversation',
  '  /stop          stop Claude',
  '  /model         show the model in use',
  '  /model sonnet  switch model (/model default goes back)',
  '  /clear         clear this window',
  '  /help          show this again',
].join('\n');
const HISTORY_KEY = 'vaultos.term.history';

let input;

export function focusTerminal() { if (input) input.focus(); }

export function initTerminal(body) {
  const out = h('div', { class: 'term-out', role: 'log', 'aria-live': 'polite', 'aria-label': 'Conversation with Claude' });
  input = h('input', { id: 'term-input', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'Tell Claude what to do in the vault' });
  const button = h('button', { type: 'submit', class: 'btn btn--primary' }, 'Send');
  const form = h('form', { class: 'term-in' }, h('label', { for: 'term-input' }, 'vault ›'), input, button);
  body.replaceChildren(out, form);

  let busy = false;
  let current = null;
  let waiting = null;
  let history = [];
  try { history = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch { /* no history */ }
  let hi = history.length;

  const stick = () => { out.scrollTop = out.scrollHeight; };
  const line = (cls, text) => { const el = h('div', { class: cls }, text); out.append(el); stick(); return el; };
  const clearWaiting = () => { if (waiting) { waiting.remove(); waiting = null; } };
  const setBusy = (on) => {
    busy = on;
    button.textContent = on ? 'Stop' : 'Send';
    button.classList.toggle('btn--primary', !on);
  };

  function onEvent(ev) {
    if (ev.t === 'text') {
      clearWaiting();
      if (!current) current = line('l-claude', '');
      current.append(ev.v);
      stick();
      return;
    }
    if (ev.t === 'break') { if (current && current.textContent.trim()) current = null; return; }
    clearWaiting();
    current = null;
    if (ev.t === 'tool') line('l-tool', `  · ${ev.name}${ev.detail ? ` ${ev.detail}` : ''}`);
    else if (ev.t === 'note' || ev.t === 'stopped') line('l-sys', ev.v);
    else if (ev.t === 'error') line('l-err', ev.v);
    else if (ev.t === 'done') {
      if (ev.error) line('l-err', ev.error);
      line('l-done', `done in ${Math.max(1, Math.round((ev.ms || 0) / 1000))} s`);
    }
  }

  async function ask(message) {
    setBusy(true);
    line('l-you', message);
    waiting = line('l-sys', 'Working ');
    waiting.append(h('span', { class: 'cursor', 'aria-hidden': 'true' }));
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vault-Token': token },
        body: JSON.stringify({ message }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `The server answered ${res.status}.`);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const raw = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (raw) { try { onEvent(JSON.parse(raw)); } catch { /* ignore a malformed line */ } }
        }
      }
    } catch (e) {
      line('l-err', `${e.message} Is Vault OS still running? Reopen it from the desktop shortcut.`);
    } finally {
      clearWaiting();
      current = null;
      setBusy(false);
    }
  }

  async function command(text) {
    line('l-you', text);
    const [cmd, ...rest] = text.slice(1).split(/\s+/);
    const arg = rest.join(' ');
    try {
      if (cmd === 'help') line('l-sys', HELP);
      else if (cmd === 'clear') out.replaceChildren();
      else if (cmd === 'new') { await post('/api/chat/new'); line('l-sys', 'New conversation started.'); }
      else if (cmd === 'stop') { await post('/api/chat/stop'); }
      else if (cmd === 'model') {
        const info = arg ? await post('/api/chat/model', { model: arg === 'default' ? '' : arg }) : await getJson('/api/chat');
        line('l-sys', `Model: ${info.model}`);
      } else line('l-err', `Unknown command /${cmd}. Type /help for the list.`);
    } catch (e) {
      line('l-err', e.message);
    }
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) { post('/api/chat/stop').catch((err) => line('l-err', err.message)); return; }
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    history = [...history.filter((x) => x !== text), text].slice(-50);
    hi = history.length;
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(history)); } catch { /* history not kept */ }
    if (text.startsWith('/')) command(text);
    else ask(text);
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' && hi > 0) { hi--; input.value = history[hi]; e.preventDefault(); }
    if (e.key === 'ArrowDown') { hi = Math.min(history.length, hi + 1); input.value = history[hi] || ''; e.preventDefault(); }
  });

  line('l-sys', 'Claude Code works here inside the vault and follows its rules. Type /help for examples and commands.');
  getJson('/api/chat').then((info) => {
    if (info.session) line('l-sys', 'Continuing the last conversation. Type /new to start fresh.');
    if (info.busy) setBusy(true);
  }).catch(() => {});
}
