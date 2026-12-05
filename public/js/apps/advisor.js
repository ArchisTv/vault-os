// Advisor: think a place or a business through with Claude (the
// business-advisor agent). The picked place's numbers go with the first
// message; when the owner agrees, the advisor writes a plan note.

import { h, fill, post, getJson, streamPost } from '../util.js';

const KEY = 'vaultos.advisor';
const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } };

const PLACE_PROMPTS = [
  'What business would fit here, and why? Give three options with the numbers behind them.',
  'What is missing here that people would pay for?',
  'What would it cost to start here, and how long until it pays?',
  'Who would my customers be here, and how do I reach them?',
];
const AGREE = 'I agree. Write the plan: steps with who, what, where, how much and when, a budget, and how we know it is done.';
const LEVEL = 'Check my level: ask me one question at a time about my skills, money and time, then update my Owner profile.';

export function mountAdvisor(body, ctx, params = {}) {
  const state = load();
  const ui = { context: params.context || state.context || null, log: state.log || [], busy: false };
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ context: ui.context, log: ui.log.slice(-80) })); } catch { /* not kept */ } };

  const ctxBar = h('div', { class: 'chat-ctx' });
  const logEl = h('div', { class: 'chat-log', role: 'log', 'aria-live': 'polite', 'aria-label': 'Conversation with the advisor' });
  const prompts = h('div', { class: 'prompts' });
  const input = h('textarea', { rows: 2, placeholder: 'Ask anything, in Latvian or English. Enter sends, Shift+Enter makes a new line.', 'aria-label': 'Message to the advisor' });
  const send = h('button', { type: 'button', class: 'btn btn--primary' }, 'Send');

  // "Explore an idea": the idea explorer researches an idea in the background
  // (market, competitors, start costs, skills, rules, risks) and makes a presentation.
  const ideaText = h('textarea', { rows: 3, placeholder: 'Describe your idea, e.g. “a mobile car-detailing van for Valmiera and nearby towns”', 'aria-label': 'Your idea' });
  const ideaGo = h('button', { type: 'button', class: 'btn btn--primary' }, 'Research it');
  const ideaBox = h('div', { class: 'idea-box', hidden: true },
    h('p', {}, h('b', {}, 'Explore an idea. '), 'The idea explorer researches it fully — who pays, the market and competitors in Latvia, what it costs to start, the skills and rules, the risks — writes it into your vault and explains it in a presentation. It takes 5–15 minutes and uses your Claude plan; you get a notice when it is done.'),
    ideaText,
    h('div', { class: 'btn-row' }, ideaGo, h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => { ideaBox.hidden = true; } }, 'Cancel')));
  ideaGo.addEventListener('click', async () => {
    const idea = ideaText.value.trim();
    if (idea.length < 8) { ideaText.focus(); return; }
    ideaGo.disabled = true;
    try {
      await post('/api/agents/run', { id: 'idea', input: idea });
      ctx.notify({ title: 'Researching your idea', body: 'The idea explorer is on it. The presentation appears in the Presentations window when it is done.', kind: 'info', app: 'agents' });
      ideaText.value = '';
      ideaBox.hidden = true;
    } catch (e) {
      ctx.notify({ title: 'Could not start the research', body: e.message, kind: 'error' });
    } finally {
      ideaGo.disabled = false;
    }
  });
  fill(body, ctxBar, logEl, ideaBox, prompts, h('div', { class: 'chat-in' }, input, send));

  let current = null;

  function bubble(kind, text) {
    const el = h('div', { class: `msg ${kind}` }, text);
    logEl.append(el);
    logEl.scrollTop = logEl.scrollHeight;
    return el;
  }

  function drawLog() {
    fill(logEl, ui.log.length ? ui.log.map((m) => h('div', { class: `msg ${m.k}` }, m.t)) : h('div', { class: 'chat-empty' },
      h('h3', {}, 'Think it through with the advisor'),
      h('p', {}, 'Pick a place on the Latvia or World map and press “Ask the advisor”, or ask about one of your businesses. It uses the numbers on the map and your vault, asks what it needs to know, and when you agree it writes a plan with steps: who, what, where and how much.')));
    logEl.scrollTop = ui.log.length ? logEl.scrollHeight : 0;
  }

  function drawCtx() {
    const vault = ctx.store.get('vault');
    const businesses = vault ? vault.businesses : [];
    fill(ctxBar,
      ui.context
        ? h('span', { class: 'chip' }, 'Talking about ', h('b', {}, ui.context.label || ui.context.id),
          h('button', { type: 'button', 'aria-label': 'Stop talking about this', title: 'Remove', onclick: () => { ui.context = null; save(); drawCtx(); drawPrompts(); } }, '×'))
        : h('span', { class: 'quiet' }, 'No place picked.'),
      businesses.length ? h('select', {
        class: 'field', 'aria-label': 'Talk about a business',
        onchange: (e) => { if (e.target.value) { ui.context = { kind: 'business', id: e.target.value, label: e.target.value }; save(); drawCtx(); drawPrompts(); } e.target.value = ''; },
      }, h('option', { value: '' }, 'Talk about a business…'), businesses.map((b) => h('option', { value: b.name }, b.name))) : null,
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn btn--ghost', disabled: ui.busy, onclick: newChat }, 'New conversation'));
  }

  function drawPrompts() {
    const list = ui.context && ['municipality', 'country', 'region', 'eu-region'].includes(ui.context.kind) ? PLACE_PROMPTS
      : ui.context && ui.context.kind === 'business' ? [`How do I start ${ui.context.id}? What does it cost and what do I need to learn?`, 'What is the biggest risk, and how do I test it cheaply?']
        : ['Where in Latvia is the most room for a cleaning business?', 'Which of my two businesses should I start first, and why?'];
    fill(prompts,
      list.map((p) => h('button', { type: 'button', disabled: ui.busy, onclick: () => ask(p) }, p.length > 60 ? `${p.slice(0, 57)}…` : p)),
      h('button', { type: 'button', disabled: ui.busy, onclick: () => ask(LEVEL) }, 'Check my level'),
      h('button', { type: 'button', class: 'idea', title: 'Research an idea of yours fully and explain it in a presentation', onclick: () => { ideaBox.hidden = false; ideaText.focus(); } }, 'Explore an idea…'),
      h('button', { type: 'button', class: 'agree', disabled: ui.busy, title: 'The advisor writes a plan note with steps, costs and who does what', onclick: () => ask(AGREE) }, 'I agree — write the plan'));
  }

  function setBusy(on) {
    ui.busy = on;
    send.textContent = on ? 'Stop' : 'Send';
    send.classList.toggle('btn--primary', !on);
    drawPrompts();
    drawCtx();
  }

  async function ask(text) {
    const message = String(text || '').trim();
    if (!message || ui.busy) return;
    setBusy(true);
    if (!ui.log.length) fill(logEl);
    ui.log.push({ k: 'you', t: message });
    bubble('you', message);
    const waiting = bubble('sys', 'Thinking…');
    current = null;
    let answer = '';
    const finishBubble = () => { if (current && answer.trim()) ui.log.push({ k: 'ai', t: answer.trim() }); current = null; answer = ''; };
    try {
      await streamPost('/api/advisor', { message, context: ui.context ? { kind: ui.context.kind, id: ui.context.id } : null }, (ev) => {
        if (ev.t === 'text') {
          waiting.remove();
          if (!current) current = bubble('ai', '');
          current.append(ev.v);
          answer += ev.v;
          logEl.scrollTop = logEl.scrollHeight;
        } else if (ev.t === 'break') {
          if (current && answer.trim()) finishBubble();
        } else if (ev.t === 'tool') {
          finishBubble();
          const line = `· ${ev.name}${ev.detail ? ` ${ev.detail}` : ''}`;
          bubble('tool', line);
          ui.log.push({ k: 'tool', t: line });
        } else if (ev.t === 'error' || (ev.t === 'done' && ev.error)) {
          waiting.remove();
          const t = ev.v || ev.error;
          bubble('err', t);
          ui.log.push({ k: 'err', t });
        } else if (ev.t === 'stopped' || ev.t === 'note') {
          bubble('sys', ev.v);
        }
      });
    } catch (e) {
      bubble('err', `${e.message} Is Vault OS still running?`);
    } finally {
      waiting.remove();
      finishBubble();
      save();
      setBusy(false);
    }
  }

  async function newChat() {
    try { await post('/api/advisor/new'); } catch (e) { ctx.notify({ title: 'Could not start over', body: e.message, kind: 'error' }); return; }
    ui.log = [];
    save();
    drawLog();
  }

  send.addEventListener('click', () => {
    if (ui.busy) { post('/api/advisor/stop').catch(() => {}); return; }
    const t = input.value;
    input.value = '';
    ask(t);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send.click(); }
  });

  const off = ctx.store.on('vault', drawCtx);
  drawLog();
  drawCtx();
  drawPrompts();
  getJson('/api/advisor').then((info) => { if (info.busy) setBusy(true); }).catch(() => {});

  function apply(p) {
    if (p.context) { ui.context = p.context; save(); drawCtx(); drawPrompts(); }
    if (p.draft) { input.value = p.draft; input.focus(); }
    if (p.ask) ask(p.ask);
  }
  apply(params);
  return { params: apply, unmount() { off(); } };
}
