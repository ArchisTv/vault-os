// Plans: agreed step plans — who does what, where, for how much and when —
// with a running total and ticks. Ticking a step writes [x] into the note.

import { h, fill, range, plural, post, noteLink } from '../util.js';

export function mountPlans(body, ctx, params = {}) {
  const ui = { picked: params.select || null, busy: '' };

  async function toggle(plan, step, done) {
    ui.busy = `${plan.name}:${step.n}`;
    try {
      await post('/api/plans/toggle', { path: plan.path, n: step.n, done });
    } catch (e) {
      ctx.notify({ title: 'The step could not be saved', body: e.message, kind: 'error' });
    }
    ui.busy = '';
  }

  function detail(model, p) {
    const pct = p.progress.total ? Math.round((p.progress.done / p.progress.total) * 100) : 0;
    return h('div', {},
      h('h2', { style: 'margin:0 0 2px;font-size:18px' }, p.name),
      h('p', { class: 'sub quiet', style: 'margin:0 0 8px' }, [p.status, p.place, p.business.join(', ')].filter(Boolean).join(' · ')),
      p.goal ? h('p', { class: 'lead' }, p.goal) : null,
      h('div', { class: 'progress', role: 'img', 'aria-label': `${p.progress.done} of ${p.progress.total} steps done` }, h('span', { style: `width:${pct}%` })),
      h('div', { class: 'money' },
        h('div', {}, h('span', {}, 'One-off costs'), h('b', {}, range(p.totals.once))),
        h('div', {}, h('span', {}, 'Running costs a month'), h('b', {}, range(p.totals.monthly))),
        h('div', {}, h('span', {}, 'Money to start (one-off + 3 months)'), h('b', {}, range(p.totals.startNeeded)))),
      p.totals.unknownCosts ? h('p', { class: 'note' }, `${plural(p.totals.unknownCosts, 'cost')} still unknown — the totals are lower than the real figure.`) : null,
      h('table', { class: 'steps' },
        h('thead', {}, h('tr', {}, ['Done', '#', 'Step', 'Who', 'Where', 'Cost', 'Time'].map((t) => h('th', {}, t)))),
        h('tbody', {}, p.steps.map((s) => h('tr', { class: s.done ? 'is-done' : '' },
          h('td', {}, h('input', {
            type: 'checkbox', checked: s.done, disabled: Boolean(ui.busy), 'aria-label': `Step ${s.n} done`,
            onchange: (e) => toggle(p, s, e.target.checked),
          })),
          h('td', { class: 'num' }, String(s.n)), h('td', { class: 'what' }, s.step), h('td', {}, s.who), h('td', {}, s.where),
          h('td', { class: 'c' }, s.costText || '—'), h('td', {}, s.time)))),
        h('tfoot', {}, h('tr', {}, h('td', { colspan: 5 }, `${p.progress.done} of ${p.progress.total} done`), h('td', { class: 'c' }, range(p.totals.steps)), h('td')))),
      p.budget.length ? h('div', { class: 'pane-sec', style: 'margin-top:12px' }, h('h3', {}, 'Budget'),
        h('table', { class: 'steps' },
          h('thead', {}, h('tr', {}, ['Item', 'One-off', 'Monthly', 'Source'].map((t) => h('th', {}, t)))),
          h('tbody', {}, p.budget.map((b) => h('tr', {}, h('td', {}, b.item), h('td', { class: 'c' }, b.once ? range(b.once) : '—'), h('td', { class: 'c' }, b.monthly ? range(b.monthly) : '—'), h('td', { class: 'quiet' }, b.source)))))) : null,
      p.endsWhen ? h('div', { class: 'pane-sec', style: 'margin-top:12px' }, h('h3', {}, 'Ends when'), h('p', { style: 'margin:0;white-space:pre-wrap' }, p.endsWhen)) : null,
      h('div', { class: 'btn-row' },
        noteLink(model, p.name, 'Open in Obsidian'),
        h('button', { type: 'button', class: 'btn', onclick: () => ctx.open('advisor', { context: { kind: 'plan', id: p.name, label: p.name }, draft: p.next ? `Help me with step ${p.next.n}: ${p.next.step}` : '' }) }, 'Ask the advisor about it'),
        p.place ? h('button', { type: 'button', class: 'btn', onclick: () => ctx.open('latvia', { select: p.place }) }, `Show ${p.place} on the map`) : null));
  }

  function render() {
    const model = ctx.store.get('vault');
    if (!model) { fill(body, h('p', { class: 'empty' }, 'Reading the vault…')); return; }
    const plans = model.plans || [];
    if (!plans.length) {
      fill(body, h('div', { class: 'chat-empty', style: 'margin:40px auto' },
        h('h3', {}, 'No plans yet'),
        h('p', {}, 'Pick a place on the Latvia or World map, talk it through with the advisor, and when you agree it writes a plan here — every step with who, what, where, how much and when.'),
        h('div', { class: 'btn-row', style: 'justify-content:center' },
          h('button', { type: 'button', class: 'btn btn--primary', onclick: () => ctx.open('latvia') }, 'Open the Latvia map'),
          h('button', { type: 'button', class: 'btn', onclick: () => ctx.open('advisor') }, 'Open the advisor'))));
      return;
    }
    if (!plans.some((p) => p.name === ui.picked)) ui.picked = plans[0].name;
    const p = plans.find((x) => x.name === ui.picked);
    fill(body, h('div', { class: 'split-view', style: 'grid-template-columns:minmax(220px,0.8fr) minmax(0,2fr)' },
      h('ul', { class: 'plan-list' }, plans.map((x) => h('li', {}, h('button', {
        type: 'button', class: 'plan-card', 'aria-pressed': String(x.name === ui.picked), onclick: () => { ui.picked = x.name; render(); },
      },
      h('span', { class: 't' }, x.name),
      h('span', { class: 'm' }, `${x.status || 'no status'} · ${x.progress.done}/${x.progress.total} steps · ${range(x.totals.startNeeded)}`),
      x.next ? h('span', { class: 'm' }, `Next: ${x.next.step}`) : null)))),
      detail(model, p)));
  }

  const off = ctx.store.on('vault', render);
  ctx.store.ensure('vault');
  render();
  return { params(q) { if (q.select) { ui.picked = q.select; render(); } }, unmount() { off(); } };
}
