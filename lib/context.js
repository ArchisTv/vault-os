'use strict';
// What the advisor is told about the thing the owner picked: a country, a
// municipality, a region, a business or a plan, with numbers and their sources.

const n0 = (x) => (x == null ? 'not known' : Math.round(x).toLocaleString('en-GB'));
const n1 = (x) => (x == null ? 'not known' : (Math.round(x * 10) / 10).toLocaleString('en-GB'));
const pct = (x) => (x == null ? 'not known' : `${n1(x)}%`);

function stemOf(name) {
  const base = String(name).replace(/\s*novads$/i, '').replace(/s$/i, '');
  return base.length > 4 ? base.slice(0, -1) : base;
}

function headlines(items, max = 6) {
  return items.slice(0, max).map((it) => {
    const a = it.analysis || {};
    return `- ${it.title} (${it.source}${it.at ? `, ${new Date(it.at).toISOString().slice(0, 10)}` : ''}; impact ${a.impact || 'not rated'}${a.method === 'claude' ? '' : ' by keyword guess'})`;
  });
}

function municipality(u, lv) {
  const d = lv.data;
  const t = (code) => {
    const s = d.tables.find((x) => x.table === code);
    return s ? `[${code} ${s.year}]` : `[${code}]`;
  };
  const region = d.regions.find((r) => r.code === u.region);
  const work = Object.entries(u.work || {}).filter(([k]) => k !== 'TOTAL' && d.sections[k]).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const total = u.work && u.work.TOTAL;
  const room = d.activities.map((a) => ({ label: a.label, v: u.room && u.room[a.code] })).filter((x) => x.v != null).sort((a, b) => b.v - a.v).slice(0, 6);
  return [
    `The owner selected ${u.name} on the Latvia map (${u.city ? 'state city' : 'municipality'}, ${region ? region.name : 'no statistical region'}).`,
    'Numbers from the Official Statistics Portal of Latvia (data.stat.gov.lv); table and year in brackets.',
    `- Residents at the start of the year: ${n0(u.pop)} (${u.popChange == null ? 'change not known' : `${n1(u.popChange)}% in a year`}) ${t('IRS031')}`,
    u.households != null ? `- Households: ${n0(u.households)}, average size ${n1(u.hhSize)} ${t('MVS011')}` : '- Households: not available for this place',
    `- Average gross wage: €${n0(u.wage)} a month; Latvia €${n0(d.national.wage)} ${t('RIG110')}`,
    `- Employment rate ${pct(u.empRate)}, unemployment ${pct(u.unempRate)}; Latvia ${pct(d.national.unempRate)} ${t('EKA140')}`,
    `- Market-sector businesses: ${n0(u.entTotal)}, ${n1(u.entPer1000)} per 1,000 residents; Latvia ${n1(d.national.entPer1000)} ${t('UZS031')}`,
    u.gaps.length ? `- Fewer businesses than a typical municipality of this size would have: ${u.gaps.map((g) => `${g.label} ${g.actual} (typical ${g.expected})`).join('; ')}` : '- No activity is clearly under-represented here.',
    u.strengths.length ? `- More than typical: ${u.strengths.map((g) => `${g.label} ${g.actual} (typical ${g.expected})`).join('; ')}` : '',
    total ? `- What residents work in: ${work.map(([k, v]) => `${d.sections[k]} ${Math.round((v / total) * 100)}%`).join(', ')} ${t('EKA071')}` : '',
    room.length ? `- Room for a new business, where 1 is a typical municipality and 5 is the cap (residents per existing business of that kind, adjusted for local wages; 5+ usually means there is none yet; few businesses can also mean little demand): ${room.map((x) => `${x.label} ${x.v >= 5 ? '5+' : x.v}`).join(', ')}` : '',
    'Business counts follow the registered address, so firms registered in Rīga may work here too.',
  ].filter(Boolean).join('\n');
}

const usd = (v) => (v >= 1e9 ? `$${(v / 1e9).toFixed(1)} bn` : v >= 1e6 ? `$${(v / 1e6).toFixed(0)} m` : `$${Math.round(v / 1e3)} k`);

// Trade by product group, when UN Comtrade's figures for the country are already saved.
function tradeLines(t) {
  if (!t || t.none || !t.exports) return [];
  const list = (rows) => rows.map((r) => `${r.name} ${usd(r.value)} (${r.share.toFixed(1)}%)`).join('; ');
  return [
    `Trade in goods (${t.source}):`,
    `- Exports total ${usd(t.exports.total)}. Largest: ${list(t.exports.top)}. Smallest: ${list(t.exports.bottom)}`,
    `- Imports total ${usd(t.imports.total)}. Largest: ${list(t.imports.top)}. Smallest: ${list(t.imports.bottom)}`,
    t.gaps.length ? `- Buys far more than it sells: ${t.gaps.map((g) => `${g.name} (imports ${usd(g.imports)}, exports ${usd(g.exports)})`).join('; ')}` : '',
  ].filter(Boolean);
}

function country(id, world, newsItems, trade) {
  const c = world.data && world.data.countries[id];
  const name = world.name(id);
  if (!c) return `The owner selected ${name} on the world map. The World Bank has no data for it.`;
  const ind = require('./world').INDICATORS;
  const values = ind.filter((i) => !i.src && c.values[i.key]).map((i) => `${i.label} ${i.digits ? n1(c.values[i.key].v) : n0(c.values[i.key].v)} ${i.unit} (${c.values[i.key].year})`);
  const med = (world.data.medians && world.data.medians[c.income]) || {};
  const occ = ind.filter((i) => i.src === 'ilo' && c.values[i.key]);
  const jobs = occ.map((i) => `${i.label} ${n0(c.values[i.key].v)}%${med[i.key] != null ? ` (typical ${n0(med[i.key])}%)` : ''}`);
  return [
    `The owner selected ${name} on the world map (${c.region}, ${c.income}${c.capital ? `, capital ${c.capital}` : ''}).`,
    'World Bank indicators, latest year each:',
    `- ${values.join('; ')}`,
    jobs.length ? `What workers do for a living (ILOSTAT, share of workers by ISCO-08 occupation group, ${c.values[occ[0].key].year}; typical for ${c.income} countries in brackets):\n- ${jobs.join('; ')}` : '',
    ...tradeLines(trade && trade.cached(id)),
    c.signals.length ? `Signals worked out from these numbers:\n${c.signals.map((s) => `- ${s.text}`).join('\n')}` : '',
    newsItems.length ? `Recent headlines about ${name}:\n${headlines(newsItems).join('\n')}` : '',
  ].filter(Boolean).join('\n');
}

const eurRange = (r) => (!r ? '?' : r.low === r.high ? `€${Math.round(r.low)}` : `€${Math.round(r.low)}–${Math.round(r.high)}`);

// The business's start-cost estimate, as lines the advisor can quote with their sources.
function estimateLines(e) {
  const rows = e.budget.map((x) => {
    const cost = [x.once ? `${eurRange(x.once)} once` : '', x.monthly ? `${eurRange(x.monthly)} a month` : ''].filter(Boolean).join(' + ') || 'cost unknown';
    return `  - ${x.item}: ${cost}${x.source ? ` (source: ${x.source})` : ''}`;
  });
  return [
    `- Start-cost estimate from the note "${e.name}" (updated ${e.updated || '?'}, confidence ${e.confidence || 'not set'}): one-off ${eurRange(e.totals.once)}, running ${eurRange(e.totals.monthly)} a month, start money (one-off + 3 months) ${eurRange(e.totals.startNeeded)}${e.totals.unknownCosts ? `; ${e.totals.unknownCosts} costs have no price yet` : ''}. Items:`,
    ...rows,
  ];
}

function business(name, model) {
  const b = model.businesses.find((x) => x.name === name);
  if (!b) return `The owner picked the business "${name}", which has no note yet.`;
  const r = (model.readiness || []).find((x) => x.business === name);
  const est = (model.estimates || []).find((e) => e.business.includes(name));
  return [
    `The owner picked the business ${b.name} (stage: ${b.status || 'not set'}). ${b.summary}`,
    `- Known parts: ${b.items.filter((i) => i.state === 'known').map((i) => i.name).join(', ') || 'none'}`,
    `- Missing parts: ${b.items.filter((i) => i.state !== 'known').map((i) => i.name).join(', ') || 'none'}`,
    `- Open questions: ${b.questions.filter((q) => q.state !== 'answered').map((q) => q.text).join(' / ') || 'none'}`,
    r ? `- Owner's level in its skills: ${r.skills.map((s) => `${s.name} ${s.level}`).join(', ') || 'no skills listed'}` : '',
    r && r.plan ? `- Current plan: ${r.plan.name} (${r.plan.status}), ${r.plan.done} of ${r.plan.total} steps done` : '- No plan yet.',
    ...(est ? estimateLines(est) : ['- No start-cost estimate yet.']),
    r && r.money && r.money.available != null ? `- Money the owner has to start: €${r.money.available}` : "- The owner's money to start: not answered yet.",
  ].filter(Boolean).join('\n');
}

// A region of a European country (Eurostat); id = "ISO3:NUTS_ID".
function euRegion(sel, regions) {
  const [iso3, rid] = String(sel.id).split(':');
  const c = regions && regions.cached(iso3);
  const r = c && c.regions && c.regions.find((x) => x.id === rid);
  if (!r) return '';
  const pct1 = (v) => (v === null || v === undefined ? 'not known' : `${v.toFixed(1)}%`);
  const sectorLine = (list) => list.map((x) => `${x.label} ${x.share.toFixed(0)}% of jobs (country ${x.country.toFixed(0)}%)`).join('; ');
  return [
    `The owner selected the region ${r.name} (${r.id}) of ${c.name} on the regions map (${c.levelText}). Figures from Eurostat; year in brackets.`,
    `- Residents: ${n0(r.pop)} (${r.popYear || '?'}), change in a year ${pct1(r.popChange)}`,
    r.gdp ? `- Income per person: ${Math.round(r.gdp.v)}% of the EU average (${r.gdp.year}); the country ${c.national.gdp ? `${Math.round(c.national.gdp.v)}%` : 'not known'}` : '- Income per person: not known',
    r.unemp ? `- Unemployment: ${r.unemp.v.toFixed(1)}% (${r.unemp.year}); the country ${c.national.unemp ? `${c.national.unemp.v.toFixed(1)}%` : 'not known'}` : '',
    r.jobs ? `- What people work in (${r.jobs.year}): ${Object.entries(r.jobs.shares).map(([k, v]) => `${c.sectors[k]} ${v.toFixed(0)}%`).join(', ')}` : '',
    r.fewer.length ? `- Clearly fewer jobs than in the country as a whole: ${sectorLine(r.fewer)}` : '',
    r.more.length ? `- Clearly more jobs than in the country as a whole: ${sectorLine(r.more)}` : '',
  ].filter(Boolean).join('\n');
}

function build(sel, { world, latvia, news, model, trade, regions }) {
  if (!sel || !sel.kind) return '';
  if (sel.kind === 'eu-region') return euRegion(sel, regions);
  if (sel.kind === 'municipality') {
    const u = latvia.unit(sel.id);
    if (!u) return '';
    const stem = stemOf(u.name);
    const re = new RegExp(`(?<![\\p{L}])${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'iu');
    const items = news.view().items.filter((it) => re.test(`${it.title} ${it.desc || ''}`));
    const lines = [municipality(u, latvia)];
    if (items.length) lines.push(`Recent headlines that mention it:\n${headlines(items, 5).join('\n')}`);
    return lines.join('\n');
  }
  if (sel.kind === 'region') {
    const r = latvia.data && latvia.data.regions.find((x) => x.code === sel.id);
    if (!r) return '';
    return [
      `The owner selected the ${r.name} statistical region of Latvia (${r.members.length} local governments).`,
      `- Residents: ${n0(r.pop)}; businesses: ${n0(r.entTotal)} (${n1(r.entPer1000)} per 1,000); average gross wage €${n0(r.wage)}; unemployment ${pct(r.unempRate)}. Source: data.stat.gov.lv.`,
    ].join('\n');
  }
  if (sel.kind === 'country') return country(sel.id, world, sel.items || [], trade);
  if (sel.kind === 'business') return business(sel.id, model);
  if (sel.kind === 'plan') {
    const p = (model.plans || []).find((x) => x.name === sel.id);
    if (!p) return '';
    return `The owner is looking at the plan "${p.name}" (${p.status}, ${p.progress.done} of ${p.progress.total} steps done, place: ${p.place || 'not set'}). Next step: ${p.next ? p.next.step : 'none'}.`;
  }
  return '';
}

module.exports = { build, stemOf };
