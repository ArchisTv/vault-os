// Agents: what keeps the system fresh and growing. Data updaters need no
// Claude; the researcher, improver and news rater do, and say so.

import { h, fill, post, timeAgo, plural } from '../util.js';

const ROLE_ORDER = ['Thinks', 'Updates', 'Updates knowledge', 'Improves'];

// An agent's report is Markdown; shown as plain text, without the ** and [[ ]] marks.
const plainText = (s) => String(s)
  .replace(/\*\*([^*]+)\*\*/g, '$1')
  .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
  .replace(/\[\[([^\]]+)\]\]/g, '$1')
  .replace(/`([^`]+)`/g, '$1');

function duration(ms) {
  if (!ms) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

export function mountAgents(body, ctx) {
  const inputs = {};

  async function act(url, payload, failTitle) {
    try { await post(url, payload); ctx.store.load('agents'); } catch (e) { ctx.notify({ title: failTitle, body: e.message, kind: 'error' }); }
  }

  function card(a) {
    const running = a.state === 'running';
    const box = h('textarea', { placeholder: a.input || '', 'aria-label': a.input || 'Input' });
    if (inputs[a.id]) box.value = inputs[a.id];
    box.addEventListener('input', () => { inputs[a.id] = box.value; });
    return h('article', { class: 'agent' },
      h('div', { class: 'agent-head' },
        h('h3', {}, a.name),
        h('span', { class: 'chip' }, a.role),
        a.claude ? h('span', { class: 'chip', title: 'Uses your Claude plan when it runs' }, 'uses Claude') : null,
        h('span', { class: 'chip state', 'data-s': a.state }, running ? 'working…' : a.state === 'failed' ? 'failed' : 'idle')),
      h('p', { class: 'does' }, a.does),
      a.input ? box : null,
      h('div', { class: 'btn-row', style: 'margin:0' },
        running
          ? (a.claude ? h('button', { type: 'button', class: 'btn', onclick: () => act('/api/agents/stop', { id: a.id }, 'Could not stop it') }, 'Stop') : h('span', { class: 'quiet' }, 'Working…'))
          : h('button', { type: 'button', class: 'btn btn--primary', onclick: () => { act('/api/agents/run', { id: a.id, input: inputs[a.id] || '' }, `${a.name} could not start`); inputs[a.id] = ''; } }, 'Run now')),
      a.canSchedule ? h('div', { class: 'sched' },
        h('label', {}, h('input', {
          type: 'checkbox', checked: a.schedule.enabled,
          onchange: (e) => act('/api/agents/schedule', { id: a.id, enabled: e.target.checked, everyHours: a.schedule.everyHours }, 'Schedule not saved'),
        }), ' Run by itself every'),
        h('select', {
          'aria-label': 'How often',
          onchange: (e) => act('/api/agents/schedule', { id: a.id, enabled: a.schedule.enabled, everyHours: Number(e.target.value) }, 'Schedule not saved'),
        }, [1, 3, 6, 12, 24, 72, 168].map((n) => h('option', { value: n, selected: n === a.schedule.everyHours }, n < 24 ? plural(n, 'hour') : n === 168 ? 'week' : plural(n / 24, 'day'))))) : null,
      h('p', { class: 'last' }, a.lastRun ? ['Last run ', h('span', { 'data-at': a.lastRun }, timeAgo(a.lastRun)), a.durationMs ? `, took ${duration(a.durationMs)}` : ''] : 'Not run yet.'),
      a.lastError ? h('p', { class: 'err' }, a.lastError) : a.lastResult ? h('p', { class: 'result' }, plainText(a.lastResult)) : null,
      a.lines.length ? h('details', { open: running },
        h('summary', {}, running ? 'What it is doing' : 'What it did'),
        h('pre', { class: 'log' }, a.lines.map((l) => `${new Date(l.at).toLocaleTimeString('en-GB')}  ${l.text}`).join('\n'))) : null);
  }

  function render() {
    const list = ctx.store.get('agents');
    if (!list) { fill(body, h('p', { class: 'empty' }, ctx.store.error('agents') || 'Loading agents…')); return; }
    const sorted = [...list].sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role));
    const scroll = body.scrollTop;
    fill(body,
      h('p', { class: 'lead' }, 'Agents think, update and improve. Data updaters run on their own; the ones marked “uses Claude” use your Claude plan, so they only run when you press Run or switch on their schedule. Schedules run only while Vault OS is open.'),
      h('div', { class: 'agents' },
        h('article', { class: 'agent' },
          h('div', { class: 'agent-head' }, h('h3', {}, 'Business advisor'), h('span', { class: 'chip' }, 'Thinks'), h('span', { class: 'chip' }, 'uses Claude')),
          h('p', { class: 'does' }, 'Thinks with you about a place or a business: ideas, what is missing, costs, customers. When you agree, it writes a plan with steps — who, what, where, how much and when.'),
          h('div', { class: 'btn-row', style: 'margin:0' }, h('button', { type: 'button', class: 'btn btn--primary', onclick: () => ctx.open('advisor') }, 'Open the advisor'))),
        sorted.map(card)));
    body.scrollTop = scroll;
  }

  const off = ctx.store.on('agents', render);
  ctx.store.ensure('agents');
  render();
  const timer = setInterval(() => { for (const el of body.querySelectorAll('[data-at]')) el.textContent = timeAgo(Number(el.dataset.at)); }, 30e3);
  return { unmount() { off(); clearInterval(timer); } };
}
