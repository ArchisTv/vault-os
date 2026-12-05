// Notes: everything the vault holds, grouped by type; each name opens the note in Obsidian.

import { h, fill, noteLink, MATURITY } from './util.js';

const ORDER = ['business', 'doc', 'profession', 'skill', 'thinking', 'instruction', 'prompt', 'problem', 'fix', 'achievement', 'book', 'news', 'source', 'hub', 'log', 'note'];
const LABEL = {
  business: 'Businesses', doc: 'Business documents', profession: 'Professions', skill: 'Skills', thinking: 'Thinking',
  instruction: 'Instructions', prompt: 'Prompts', problem: 'Problems', fix: 'Fixes', achievement: 'Achievements',
  book: 'Books', news: 'News notes', source: 'Sources', hub: 'Hubs', log: 'Daily logs', note: 'Other notes',
};

let model = null;
let query = '';
let list = null;

function draw() {
  const q = query.trim().toLowerCase();
  const notes = model.notes.filter((n) => !q || [n.name, n.summary, n.type, n.status, ...(n.tags || [])].join(' ').toLowerCase().includes(q));
  const types = [...new Set(notes.map((n) => n.type))].sort((a, b) => (ORDER.indexOf(a) + 99 * (ORDER.indexOf(a) < 0)) - (ORDER.indexOf(b) + 99 * (ORDER.indexOf(b) < 0)));
  fill(list,
    notes.length ? null : h('p', { class: 'empty' }, q ? 'No note matches.' : 'The vault has no notes yet.'),
    types.map((t) => {
      const group = notes.filter((n) => n.type === t).sort((a, b) => a.name.localeCompare(b.name));
      return h('section', { class: 'notes-group' },
        h('h3', {}, `${LABEL[t] || t} (${group.length})`),
        h('ul', { class: 'notes-list' }, group.map((n) => h('li', {},
          noteLink(model, n.name),
          n.status ? h('span', { class: `chip chip--m${n.maturity}` }, n.status) : h('span', { class: 'chip' }, MATURITY[n.maturity] === 'missing' ? 'no status' : MATURITY[n.maturity]),
          n.summary ? h('span', { class: 'sum' }, n.summary) : null))));
    }));
}

export function renderNotes(body, data) {
  model = data;
  if (!list || !body.contains(list)) {
    const input = h('input', {
      type: 'search',
      placeholder: 'Find a note by name, tag or summary',
      'aria-label': 'Find a note',
      oninput: (e) => { query = e.target.value; draw(); },
    });
    list = h('div');
    body.replaceChildren(h('div', { class: 'notes-tools' }, input), list);
  }
  draw();
}
