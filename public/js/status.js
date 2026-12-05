// "Done and not done": what each business already has, what it lacks,
// what was finished (from the daily logs) and what is still open.

import { h, fill, noteLink, timeAgo, plural } from './util.js';

const STATE_TEXT = { known: 'known', partial: 'partly known', missing: 'missing' };
const dateFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

function business(model, b, openKeys) {
  const p = b.progress;
  const total = p.known + p.partial + p.missing;
  const missing = b.items.filter((i) => i.state === 'missing').map((i) => i.name);
  const open = b.questions.filter((q) => q.state !== 'answered');
  return h('article', { class: 'biz' },
    h('div', { class: 'biz-head' },
      h('span', { class: 'biz-name' }, noteLink(model, b.name)),
      h('span', { class: 'chip', title: 'Stage of the business' }, b.status || 'no stage')),
    h('div', { class: 'track', role: 'img', 'aria-label': `${p.known} of ${total} parts known, ${p.partial} partly known, ${p.missing} missing` },
      b.items.map((i) => h('span', { class: `s-${i.state}`, title: `${i.name}: ${STATE_TEXT[i.state]}` }))),
    // The name of each part under its segment; shown when the window is wide enough to read them.
    h('div', { class: 'track-labels', 'aria-hidden': 'true' },
      b.items.map((i) => h('span', { 'data-s': i.state, title: `${i.name}: ${STATE_TEXT[i.state]}` }, i.name))),
    h('p', { class: 'biz-gaps' },
      `${p.known} of ${total} parts known, ${p.partial} partly. `,
      missing.length ? [h('b', {}, 'Missing: '), missing.join(', '), '.'] : 'Nothing missing.'),
    b.questions.length
      ? h('details', { class: 'qs', 'data-key': b.name, open: openKeys.has(b.name) },
        h('summary', {}, open.length ? `${plural(open.length, 'open question')} for the owner` : 'All questions answered'),
        h('ol', { class: 'qlist' }, b.questions.map((q) => h('li', { 'data-state': q.state, title: q.note || null },
          q.text, q.state === 'partial' ? h('span', { class: 'chip chip--m2' }, 'partly answered') : null))))
      : null);
}

function done(model) {
  if (!model.done.length) return h('p', { class: 'empty' }, 'Nothing logged yet. Finished work is read from the daily notes in 11_LOG.');
  return h('ul', { class: 'ledger' }, model.done.map((d) => {
    const when = new Date(`${d.date}T12:00:00`);
    return h('li', {},
      h('time', { datetime: d.date }, Number.isNaN(when.getTime()) ? d.date : dateFmt.format(when)),
      h('strong', {}, noteLink(model, d.date, d.topic)),
      d.did ? h('span', { class: 'did' }, d.did) : null,
      d.created.length ? h('span', { class: 'quiet narrow' }, ` ${plural(d.created.length, 'note')} created.`) : null);
  }));
}

function todo(model) {
  if (!model.openLoops.length) return h('p', { class: 'empty' }, 'No open loops in Home.');
  return h('ul', { class: 'ledger ledger--todo' }, model.openLoops.map((t) => h('li', {}, t)));
}

function health(model) {
  const hl = model.health;
  const row = (n, text, bad) => h('li', { class: bad && n ? 'bad' : null }, h('b', {}, n), ` ${text}`);
  return h('ul', { class: 'health' },
    row(hl.dangling.length, 'broken links', true),
    row(hl.orphans.length, 'notes nothing links to', true),
    row(hl.oneWay.length, 'one-way connections', true),
    row(model.counts.stubs, 'stubs to expand'),
    row(model.counts.unknowns, 'facts still to research'),
    row(model.counts.notes, 'notes in total'));
}

function changes(model, activity) {
  if (!activity.length) {
    return h('p', { class: 'empty' }, 'No changes yet. Edits made in Obsidian or from the terminal appear here as they happen.');
  }
  return h('ul', { class: 'changes' }, activity.slice(0, 10).map((a) => h('li', {},
    h('span', { class: 'kind' }, a.kind),
    a.kind === 'removed' ? h('span', {}, a.name) : noteLink(model, a.name),
    h('span', { class: 'when', 'data-at': a.at }, timeAgo(a.at)))));
}

export function renderStatus(body, model, activity) {
  const openKeys = new Set([...body.querySelectorAll('details[open]')].map((d) => d.dataset.key));
  const scroll = body.scrollTop;
  fill(body,
    model.focus ? h('div', { class: 'block' }, h('h3', {}, 'Now'), h('p', { class: 'focus' }, model.focus)) : null,
    h('div', { class: 'block' }, h('h3', {}, 'Businesses'),
      model.businesses.length ? model.businesses.map((b) => business(model, b, openKeys))
        : h('p', { class: 'empty' }, 'No business notes yet. Tell Claude in the terminal: new business, and its name.')),
    h('div', { class: 'block two' },
      h('div', {}, h('h3', {}, 'Done'), done(model)),
      h('div', {}, h('h3', {}, 'Not done yet'), todo(model))),
    h('div', { class: 'block' }, h('h3', {}, 'Vault health'), health(model)),
    h('div', { class: 'block' }, h('h3', {}, 'Live changes'), changes(model, activity)));
  body.scrollTop = scroll;
}
