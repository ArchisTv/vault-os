// The map: which sectors have a business (highlighted) and which are empty
// (hatched), which kinds of knowledge each business has, and its people.

import { h, s, fill, noteLink, plural, MATURITY } from './util.js';

const TABS = [['sectors', 'Sectors'], ['coverage', 'Coverage'], ['people', 'People']];
const ui = { tab: 'sectors', sector: null, cell: null, first: true };
try { ui.tab = localStorage.getItem('vaultos.map.tab') || 'sectors'; } catch { /* default tab */ }

function wrap(label, max = 12) {
  const lines = [];
  for (const word of label.split(' ')) {
    const last = lines[lines.length - 1];
    if (last && `${last} ${word}`.length <= max) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

function hexPoints(cx, cy, r) {
  return Array.from({ length: 6 }, (_, i) => {
    const a = (Math.PI / 180) * (60 * i - 90);
    return `${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`;
  }).join(' ');
}

function sectorsView(model, rerender) {
  const R = 64;
  const W = Math.sqrt(3) * R;
  const perRow = 5;
  const pad = 10;
  const rows = Math.ceil(model.sectors.length / perRow);
  const width = pad * 2 + W * (perRow + 0.5);
  const height = pad * 2 + 2 * R + 1.5 * R * (rows - 1);
  const svg = s('svg', { class: `hexmap${ui.first ? ' is-new' : ''}`, viewBox: `0 0 ${width.toFixed(0)} ${height.toFixed(0)}`, role: 'group', 'aria-label': 'Sectors map' },
    model.sectors.map((sec, i) => {
      const row = Math.floor(i / perRow);
      const col = i % perRow;
      const cx = pad + W / 2 + col * W + (row % 2 ? W / 2 : 0);
      const cy = pad + R + row * 1.5 * R;
      const land = sec.businesses.length > 0;
      const lines = wrap(sec.label);
      const sub = land ? plural(sec.businesses.length, 'business', 'businesses') : 'nothing yet';
      const y0 = cy - ((lines.length - 1) * 16) / 2 - 6;
      const pick = () => { ui.sector = ui.sector === sec.id ? null : sec.id; rerender(); };
      return s('g', {
        class: `hex ${land ? 'is-land' : 'is-gap'}${ui.sector === sec.id ? ' is-picked' : ''}`,
        style: `--i:${i}`,
        tabindex: '0',
        role: 'button',
        'aria-pressed': String(ui.sector === sec.id),
        'aria-label': `${sec.label}: ${land ? sec.businesses.join(', ') : 'no business yet'}`,
        onclick: pick,
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } },
      },
      s('polygon', { points: hexPoints(cx, cy, R - 3) }),
      lines.map((line, j) => s('text', { class: 'h-label', x: cx.toFixed(1), y: (y0 + j * 16).toFixed(1) }, line)),
      s('text', { class: 'h-sub', x: cx.toFixed(1), y: (y0 + lines.length * 16 + 6).toFixed(1) }, sub));
    }));

  const picked = model.sectors.find((x) => x.id === ui.sector);
  return [
    svg,
    h('ul', { class: 'legend' },
      h('li', {}, h('i', { class: 'sw-land' }), 'You have a business here'),
      h('li', {}, h('i', { class: 'sw-gap' }), 'Nothing here yet')),
    picked ? h('div', { class: 'pick' },
      h('h4', {}, picked.label),
      picked.businesses.length
        ? h('ul', {}, picked.businesses.map((b) => h('li', {}, noteLink(model, b))))
        : h('p', { class: 'quiet' }, 'No business in this sector yet. To add one, type “new business” and its name in the terminal.'))
      : h('p', { class: 'quiet narrow' }, 'Pick a sector to see its businesses. Sectors come from each business’s tags; the list is in .vault-os/config.json.'),
  ];
}

function coverageView(model, rerender) {
  const cols = model.coverageColumns;
  const picked = ui.cell && model.businesses.find((b) => b.name === ui.cell.b);
  const pickedCol = ui.cell && cols.find((c) => c.id === ui.cell.c);
  const list = picked && pickedCol ? picked.coverage[pickedCol.id] || [] : [];
  return [
    h('table', { class: 'grid' },
      h('thead', {}, h('tr', {}, h('th', {}, h('span', { class: 'sr-only' }, 'Business')), cols.map((c) => h('th', { scope: 'col' }, c.label)))),
      h('tbody', {}, model.businesses.map((b) => h('tr', {},
        h('th', { scope: 'row' }, b.name),
        cols.map((c) => {
          const notes = b.coverage[c.id] || [];
          const m = notes.length ? Math.max(1, ...notes.map((n) => n.maturity)) : 0;
          const on = ui.cell && ui.cell.b === b.name && ui.cell.c === c.id;
          return h('td', {}, h('button', {
            type: 'button',
            class: 'cell',
            'data-m': m,
            'aria-pressed': String(Boolean(on)),
            'aria-label': `${b.name}, ${c.label}: ${notes.length ? `${plural(notes.length, 'note')}, best is ${MATURITY[m]}` : 'nothing yet'}`,
            onclick: () => { ui.cell = on ? null : { b: b.name, c: c.id }; rerender(); },
          }, notes.length || ''));
        }))))),
    h('ul', { class: 'legend' },
      h('li', {}, h('i', { class: 'sw-land' }), 'Verified or decided'),
      h('li', {}, h('i', { class: 'sw-soft' }), 'Written'),
      h('li', {}, h('i', { class: 'sw-start' }), 'Started (stub)'),
      h('li', {}, h('i', { class: 'sw-gap' }), 'Missing')),
    picked && pickedCol
      ? h('div', { class: 'pick' },
        h('h4', {}, `${pickedCol.label} for ${picked.name}`),
        list.length
          ? h('ul', {}, list.map((n) => h('li', {}, noteLink(model, n.name), ' ', h('span', { class: `chip chip--m${n.maturity}` }, n.status || MATURITY[n.maturity]))))
          : h('p', { class: 'quiet' }, 'Nothing written yet.'))
      : h('p', { class: 'quiet narrow' }, 'Pick a square to see the notes behind it.'),
  ];
}

function peopleView(model) {
  if (!model.businesses.length) return h('p', { class: 'empty' }, 'No businesses yet.');
  return h('div', { class: 'people' }, model.businesses.map((b) => {
    const c = b.people.customer;
    return h('div', { class: 'people-row' },
      h('h4', {}, noteLink(model, b.name)),
      h('dl', {},
        h('dt', {}, 'Roles needed'),
        h('dd', {}, b.people.roles.length
          ? b.people.roles.map((r) => h('span', { class: `chip chip--m${r.maturity}` }, noteLink(model, r.name), ` ${r.status || ''}`))
          : h('span', { class: 'chip chip--gap' }, 'none written')),
        h('dt', {}, 'Customers'),
        h('dd', {}, c.state === 'missing'
          ? h('span', { class: 'chip chip--gap' }, 'not known yet')
          : [h('span', {}, c.value), c.state === 'partial' ? h('span', { class: 'chip chip--m2' }, 'partly known') : null])));
  }));
}

export function renderMap(body, model) {
  const rerender = () => renderMap(body, model);
  const view = ui.tab === 'coverage' ? coverageView(model, rerender) : ui.tab === 'people' ? peopleView(model) : sectorsView(model, rerender);
  const scroll = body.scrollTop;
  fill(body,
    h('div', { class: 'seg tabs', role: 'tablist', 'aria-label': 'Map views' }, TABS.map(([id, label]) => h('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': String(ui.tab === id),
      onclick: () => {
        ui.tab = id;
        try { localStorage.setItem('vaultos.map.tab', id); } catch { /* not remembered */ }
        rerender();
      },
    }, label))),
    view);
  body.scrollTop = scroll;
  ui.first = false;
}
