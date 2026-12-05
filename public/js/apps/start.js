// Start a business: for each business, how to start (the plan's next steps),
// how much money it needs, and the owner's level in the skills it takes.

import { h, fill, eur, range, plural, noteLink } from '../util.js';

const LEVEL_TEXT = { unknown: 'not answered', none: 'none', beginner: 'beginner', competent: 'competent', pro: 'pro' };

function meter(cells, title, text) {
  return h('div', { class: 'meter' }, h('h4', {}, title), h('div', { class: 'meter-bar', 'aria-hidden': 'true' }, cells.map((c) => h('span', { class: c }))), h('p', {}, text));
}

function ownerBox(model, ctx) {
  const o = model.owner;
  const cell = (label, v) => h('div', {}, h('span', {}, label), v ? h('b', {}, v) : h('b', { class: 'unk' }, 'not answered'));
  if (!o) {
    return h('div', { class: 'note' }, 'There is no Owner profile yet, so your level is unknown. ',
      h('button', { type: 'button', class: 'btn', onclick: () => ctx.open('advisor', { ask: 'Check my level: ask me one question at a time about my skills, money and time, then write my Owner profile.' }) }, 'Fill it in with the advisor'));
  }
  return h('div', {},
    h('div', { class: 'owner' },
      cell('Money to start', o.money != null ? eur(o.money) : null),
      cell('Monthly costs you can carry', o.monthly != null ? eur(o.monthly) : null),
      cell('Hours a week', o.hours != null ? String(o.hours) : null),
      cell('Where', o.location),
      cell('Skills answered', `${o.skills.filter((s) => s.level !== 'unknown').length} of ${o.skills.length}`)),
    h('div', { class: 'btn-row', style: 'margin:0 0 6px' },
      noteLink(model, o.name, 'Open your profile'),
      h('button', { type: 'button', class: 'btn', onclick: () => ctx.open('advisor', { ask: 'Check my level: ask me one question at a time about my skills, money and time, then update my Owner profile.' }) }, 'Check my level with the advisor')));
}

// The start-cost estimate's budget, shown until a plan has its own budget.
function estimateTable(model, est) {
  const cell = (v, text) => (v ? range(v) : text || '');
  return h('div', { class: 'pane-sec', style: 'margin-top:10px' },
    h('h3', {}, 'What the money is for'),
    h('table', { class: 'steps' },
      h('thead', {}, h('tr', {}, ['Item', 'One-off', 'Monthly'].map((t) => h('th', {}, t)))),
      h('tbody', {}, est.budget.map((x) => h('tr', { title: x.source ? `Source: ${x.source}` : '' },
        h('td', { class: 'what' }, x.item),
        h('td', { class: 'c' }, cell(x.once, x.onceText)),
        h('td', { class: 'c' }, cell(x.monthly, x.monthlyText)))))),
    h('p', { class: 'src' }, 'An estimate from ', noteLink(model, est.name), est.updated ? `, updated ${est.updated}` : '',
      est.confidence ? `, confidence ${est.confidence}` : '', '. ',
      est.totals.unknownCosts ? `${plural(est.totals.unknownCosts, 'cost')} still without a price. ` : '',
      'Hover a row for its source.'));
}

function business(model, b, r, ctx) {
  const plan = r.plan ? model.plans.find((p) => p.name === r.plan.name) : null;
  const skillCells = r.skills.map((s) => (s.score == null ? 'unk' : s.score >= 2 ? 'on' : s.score === 1 ? 'half' : ''));
  const needed = r.money.needed || null;
  const estimate = r.money.basis === 'estimate' ? (model.estimates || []).find((e) => e.name === r.money.estimate) : null;
  const have = r.money.available;
  const moneyCells = needed && needed.high > 0 && have != null
    ? Array.from({ length: 10 }, (_, i) => ((i + 1) / 10 <= have / needed.high ? 'on' : ''))
    : Array.from({ length: 10 }, () => 'unk');
  const stepCells = plan && plan.progress.total ? plan.steps.map((s) => (s.done ? 'on' : '')) : ['unk'];
  const ask = (text) => ctx.open('advisor', { context: { kind: 'business', id: b.name, label: b.name }, ask: text });
  return h('section', { class: 'ready' },
    h('div', { class: 'biz-head' }, h('h3', {}, noteLink(model, b.name)), h('span', { class: 'chip' }, b.status || 'no stage')),
    h('div', { class: 'meters' },
      meter(skillCells, 'Your level', r.skills.length
        ? `${r.skillsReady} of ${r.skills.length} skills at competent or better${r.skills.length - r.skillsKnown ? `; ${r.skills.length - r.skillsKnown} not answered` : ''}.`
        : 'No skills listed for this business.'),
      meter(moneyCells, 'Money', needed
        ? `Needs ${range(needed)} to start${estimate ? ' (estimate, no plan yet)' : ''}${have != null ? `; you have ${eur(have)}` : '; your money is not answered'}.`
        : 'Not known until there is a start-cost estimate or a plan with a budget.'),
      meter(stepCells, 'Plan', plan ? `${plan.progress.done} of ${plan.progress.total} steps done (${plan.status}).` : 'No plan yet.')),
    h('div', { class: 'chips', 'aria-label': 'Skills this business needs' }, r.skills.map((s) => h('span', { class: 'chip lvl', 'data-l': s.level, title: `Your level: ${LEVEL_TEXT[s.level]}` }, `${s.name}: ${LEVEL_TEXT[s.level]}`))),
    estimate ? estimateTable(model, estimate) : null,
    plan
      ? h('div', { class: 'pane-sec', style: 'margin-top:10px' },
        h('h3', {}, 'How to start — next steps'),
        h('table', { class: 'steps' },
          h('thead', {}, h('tr', {}, ['', 'Step', 'Who', 'Where', 'Cost'].map((t) => h('th', {}, t)))),
          h('tbody', {}, plan.steps.filter((s) => !s.done).slice(0, 4).map((s) => h('tr', {},
            h('td', { class: 'num' }, String(s.n)), h('td', { class: 'what' }, s.step), h('td', {}, s.who), h('td', {}, s.where), h('td', { class: 'c' }, s.costText || '—'))))),
        h('div', { class: 'btn-row' },
          h('button', { type: 'button', class: 'btn btn--primary', onclick: () => ctx.open('plans', { select: plan.name }) }, 'Open the plan'),
          h('button', { type: 'button', class: 'btn', onclick: () => ask(`Help me with the next step of ${plan.name}.`) }, 'Help with the next step')))
      : h('div', { class: 'btn-row' },
        h('button', { type: 'button', class: 'btn btn--primary', onclick: () => ask(`Make a start plan for ${b.name}: where to start, steps with who, what, where, how much and when, and a budget. Ask me what you need to know first, one question at a time.`) }, 'Make a start plan with the advisor'),
        h('button', { type: 'button', class: 'btn', onclick: () => ctx.open('latvia', {}) }, 'Find a place on the map')));
}

export function mountStart(body, ctx) {
  function render() {
    const model = ctx.store.get('vault');
    if (!model) { fill(body, h('p', { class: 'empty' }, 'Reading the vault…')); return; }
    fill(body,
      h('p', { class: 'lead' }, 'For each business: how to start, how much money it takes, and your level in the skills it needs. Gaps are hatched — fill them in with the advisor.'),
      ownerBox(model, ctx),
      model.businesses.length
        ? model.businesses.map((b) => business(model, b, model.readiness.find((r) => r.business === b.name) || { skills: [], skillsKnown: 0, skillsReady: 0, money: {}, plan: null }, ctx))
        : h('p', { class: 'empty' }, 'No businesses yet. Tell the advisor or the terminal: new business, and its name.'),
      h('p', { class: 'src' }, `Start money = one-off costs plus three months of running costs, from the plan’s budget — or, until a plan has one, from the business’s start-cost estimate. Your level comes from the Skills table in your Owner profile (${plural(model.plans.length, 'plan')} in the vault).`));
  }
  const off = ctx.store.on('vault', render);
  ctx.store.ensure('vault');
  render();
  return { unmount() { off(); } };
}
