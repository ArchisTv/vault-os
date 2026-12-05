// Latvia: every municipality and state city coloured by room for a new
// business, residents, wages, jobs or businesses per resident. Pick a place to
// see what is missing there, what people work in, and talk it through.

import { h, fill, num, eur, plural, timeAgo, safeHref, cmpRows } from '../util.js';
import { createMap, quantiles, diverging, legend } from '../mapview.js';

const KEY = 'vaultos.latvia';
const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } })();
const fold = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const pct = (v) => (v == null ? '—' : `${num(v, 1)}%`);

const METRICS = [
  { key: 'room', label: 'Room for a new business', activity: true, unitsOnly: true, value: (u, a) => (u.room ? u.room[a] : null), fmt: (v) => (v == null ? 'market too small' : v >= 5 ? '5×+' : `${num(v, 1)}×`) },
  { key: 'actPer1000', label: 'Businesses of this kind per 1,000 residents', activity: true, value: (u, a) => (u.pop && u.ent ? ((u.ent[a] || 0) / u.pop) * 1000 : null), fmt: (v) => num(v, 1) },
  { key: 'pop', label: 'Residents', value: (u) => u.pop, fmt: (v) => num(v) },
  { key: 'popChange', label: 'Change in residents in a year', diverging: true, value: (u) => u.popChange, fmt: pct },
  { key: 'wage', label: 'Average gross wage a month', value: (u) => u.wage, fmt: eur },
  { key: 'entPer1000', label: 'All businesses per 1,000 residents', value: (u) => u.entPer1000, fmt: (v) => num(v, 1) },
  { key: 'unempRate', label: 'Unemployment rate', value: (u) => u.unempRate, fmt: pct },
  { key: 'empRate', label: 'Employment rate', value: (u) => u.empRate, fmt: pct },
];

// The same stem the server uses: "Valmieras novads" → "Valmier", so "Valmierā" matches too.
function stemOf(name) {
  const base = String(name).replace(/\s*novads$/i, '').replace(/s$/i, '');
  return base.length > 4 ? base.slice(0, -1) : base;
}


export function mountLatvia(body, ctx, params = {}) {
  const ui = {
    metric: saved.metric || 'room',
    activity: saved.activity || 'N81',
    level: saved.level || 'units',
    picked: params.select || saved.picked || null,
  };
  let map = null;
  let mapFor = null;
  const remember = () => { try { localStorage.setItem(KEY, JSON.stringify({ metric: ui.metric, activity: ui.activity, level: ui.level, picked: ui.picked })); } catch { /* not kept */ } };

  const tools = h('div', { class: 'app-tools' });
  const mapCol = h('div');
  const panel = h('aside', { class: 'panel', 'aria-live': 'polite' });
  fill(body, tools, h('div', { class: 'split-view' }, mapCol, panel));

  const data = () => ctx.store.get('latvia');
  const metric = () => METRICS.find((m) => m.key === ui.metric) || METRICS[0];
  const activityLabel = (d) => ((d.activities || []).find((a) => a.code === ui.activity) || {}).label || ui.activity;
  const unitOf = (d, id) => d.units.find((u) => u.id === id);
  const regionOf = (d, code) => d.regions.find((r) => r.code === code);
  const regionValue = (r, m) => (m.key === 'actPer1000' ? (r.pop && r.ent ? ((r.ent[ui.activity] || 0) / r.pop) * 1000 : null) : m.value(r, ui.activity));
  const byRegion = () => ui.level === 'regions' && !metric().unitsOnly;

  // A place can be given by its map id or by its name ("Jūrmala", "Līvānu novads").
  function resolve(sel) {
    const d = data();
    if (!d || !sel || String(sel).startsWith('LV0')) return sel;
    const f = fold(sel);
    const exact = d.units.find((x) => x.id === sel || fold(x.name) === f || fold(x.id) === f);
    if (exact) return exact.id;
    // "Līvāni" or "Līvānos" for "Līvānu novads": same stem.
    const near = d.units.find((x) => !x.city && f.startsWith(fold(x.name.replace(/\s*novads$/i, '')).slice(0, -1)));
    return near ? near.id : sel;
  }

  function valueOf(d, id) {
    const m = metric();
    const u = unitOf(d, id);
    if (!u) return null;
    if (byRegion()) { const r = regionOf(d, u.region); return r ? regionValue(r, m) : null; }
    return m.value(u, ui.activity);
  }

  function drawTools(d) {
    const m = metric();
    const search = h('input', { type: 'search', list: 'lv-places', placeholder: 'Find a place', 'aria-label': 'Find a place' });
    search.addEventListener('change', () => {
      const u = d.units.find((x) => fold(x.name) === fold(search.value));
      if (u) { ui.level = 'units'; pick(u.id); search.value = ''; }
    });
    fill(tools,
      h('label', {}, 'Colour by', h('select', { onchange: (e) => { ui.metric = e.target.value; remember(); render(); } },
        METRICS.map((x) => h('option', { value: x.key, selected: x.key === ui.metric }, x.label)))),
      m.activity ? h('label', {}, 'for', h('select', { onchange: (e) => { ui.activity = e.target.value; remember(); render(); } },
        (d.activities || []).map((a) => h('option', { value: a.code, selected: a.code === ui.activity }, a.label)))) : null,
      h('div', { class: 'seg', role: 'group', 'aria-label': 'Show' },
        [['units', 'Municipalities'], ['regions', 'Regions']].map(([id, text]) => h('button', {
          type: 'button', 'aria-pressed': String(ui.level === id), disabled: id === 'regions' && m.unitsOnly,
          title: id === 'regions' && m.unitsOnly ? 'Room for a new business is worked out per municipality' : null,
          onclick: () => { ui.level = id; if (id === 'units' && ui.picked && ui.picked.startsWith('LV0')) ui.picked = null; remember(); render(); },
        }, text))),
      search,
      h('datalist', { id: 'lv-places' }, d.units.map((u) => h('option', { value: u.name }))));
  }

  function paint(d) {
    const m = metric();
    const values = byRegion() ? d.regions.map((r) => regionValue(r, m)) : d.units.map((u) => m.value(u, ui.activity));
    let cls;
    let labels;
    let kind = 'seq';
    if (m.diverging) {
      const scale = (v) => (v == null ? null : v <= -1.5 ? 'd0' : v < -0.5 ? 'd1' : v <= 0.5 ? 'd2' : v < 1.5 ? 'd3' : 'd4');
      cls = (id) => scale(valueOf(d, id));
      labels = ['−1.5% or more', '−0.5 to −1.5%', 'about the same', '+0.5 to +1.5%', '+1.5% or more'];
      kind = 'div';
    } else {
      const q = quantiles(values);
      cls = (id) => q.cls(valueOf(d, id));
      labels = q.breaks.length ? [`< ${m.fmt(q.breaks[0])}`, `${m.fmt(q.breaks[0])}+`, `${m.fmt(q.breaks[1])}+`, `${m.fmt(q.breaks[2])}+`, `${m.fmt(q.breaks[3])}+`] : [];
    }
    map.paint(cls);
    const title = `${m.label}${m.activity ? `: ${activityLabel(d)}` : ''}${byRegion() ? ' (by region)' : ''}`;
    const lg = legend({ title, kind, labels, noData: m.key === 'room' ? 'Market too small' : 'No data' });
    const old = mapCol.querySelector('.scale');
    if (old) old.replaceWith(lg); else map.el.after(lg);
    // Where the owner already has a plan: a yellow dot.
    const vault = ctx.store.get('vault');
    const planPlaces = vault && vault.plans ? vault.plans.map((p) => fold(p.place)).filter(Boolean) : [];
    map.pins(d.units.filter((u) => planPlaces.some((p) => p && (fold(u.name).startsWith(p) || p.startsWith(fold(stemOf(u.name)))))).map((u) => u.id));
  }

  function tooltipFor(id, el) {
    const d = data();
    const m = metric();
    const u = unitOf(d, id);
    if (!u) return null;
    const item = d.geo.items.find((x) => x.d === el.getAttribute('d'));
    const merged = item && item.partOf ? h('span', {}, `${item.name}: part of ${item.partOf} since ${item.since}`, h('br')) : null;
    if (byRegion()) {
      const r = regionOf(d, u.region);
      return [h('b', {}, r ? r.name : 'No region'), merged, r ? `${m.label}: ${m.fmt(regionValue(r, m))}` : ''];
    }
    return [h('b', {}, u.name), merged, `${m.label}${m.activity ? ` (${activityLabel(d)})` : ''}: ${m.fmt(m.value(u, ui.activity))}`];
  }

  function bestList(d) {
    const m = metric();
    if (!m.activity) return null;
    const rows = d.units.map((u) => ({ u, v: m.value(u, ui.activity) })).filter((r) => r.v != null)
      .sort((a, b) => (m.key === 'room' ? b.v - a.v : a.v - b.v)).slice(0, 8);
    return h('div', { class: 'pane-sec', style: 'margin-top:12px' },
      h('h3', {}, m.key === 'room' ? `Most room for: ${activityLabel(d)}` : `Fewest per resident: ${activityLabel(d)}`),
      h('ol', { class: 'rank' }, rows.map((r, i) => h('li', {}, h('button', { type: 'button', onclick: () => pick(r.u.id) },
        h('span', { class: 'n' }, String(i + 1)), h('span', {}, r.u.name), h('span', { class: 'v' }, m.fmt(r.v)))))),
      m.key === 'room' ? h('p', { class: 'note' }, 'Room = residents per existing business of this kind, compared with the typical municipality (1× = typical), times the local wage level against Latvia’s. Few businesses can mean an open gap — or little demand. Check it on the ground before you spend money.') : null);
  }

  function drawMap(d) {
    if (mapFor !== d.geo) {
      mapFor = d.geo;
      map = createMap({ width: d.geo.width, height: d.geo.height, items: d.geo.items, label: 'Map of Latvian municipalities', onPick: (id) => pick(id), tooltip: tooltipFor });
    }
    const t = (d.tables || []).map((x) => `${x.table} ${x.year}`).join(', ');
    fill(mapCol, map.el, bestList(d),
      h('p', { class: 'src' }, `Numbers: ${d.source} — tables ${t}. ${d.geo.source}. ${d.regionSource}. Business counts follow the registered address. Varakļāni is shown as part of Madona, which it joined on 1 July 2025.`));
    paint(d);
    if (ui.picked) map.pick(ui.picked.startsWith('LV0') ? d.units.filter((u) => u.region === ui.picked).map((u) => u.id) : ui.picked);
  }

  function regionPanel(d, r) {
    const members = d.units.filter((u) => u.region === r.code);
    fill(panel,
      h('div', {}, h('h2', {}, r.name), h('p', { class: 'sub' }, `Statistical region · ${plural(members.length, 'local government')}`),
        h('div', { class: 'btn-row' }, h('button', { type: 'button', class: 'btn btn--primary', onclick: () => ctx.open('advisor', { context: { kind: 'region', id: r.code, label: r.name } }) }, `Ask the advisor about ${r.name}`))),
      h('dl', { class: 'kv' },
        h('dt', {}, 'Residents'), h('dd', {}, num(r.pop)),
        h('dt', {}, 'Businesses per 1,000 residents'), h('dd', {}, num(r.entPer1000, 1), h('small', {}, `Latvia ${num(d.national.entPer1000, 1)}`)),
        h('dt', {}, 'Average gross wage'), h('dd', {}, eur(r.wage), h('small', {}, `Latvia ${eur(d.national.wage)}`)),
        h('dt', {}, 'Unemployment'), h('dd', {}, pct(r.unempRate), h('small', {}, `Latvia ${pct(d.national.unempRate)}`))),
      h('div', { class: 'pane-sec' }, h('h3', {}, 'Places in this region'),
        h('ol', { class: 'rank' }, members.sort((a, b) => (b.pop || 0) - (a.pop || 0)).map((u, i) => h('li', {}, h('button', { type: 'button', onclick: () => { ui.level = 'units'; pick(u.id); } },
          h('span', { class: 'n' }, String(i + 1)), h('span', {}, u.name), h('span', { class: 'v' }, num(u.pop))))))));
  }

  function unitPanel(d, u) {
    const r = regionOf(d, u.region);
    const total = u.work && u.work.TOTAL;
    const lvTotal = d.national.work && d.national.work.TOTAL;
    const work = total ? Object.entries(u.work).filter(([k]) => k !== 'TOTAL' && d.sections[k]).sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([k, v]) => ({ label: d.sections[k], v: (v / total) * 100, ref: lvTotal ? ((d.national.work[k] || 0) / lvTotal) * 100 : null })) : [];
    const room = (d.activities || []).map((a) => ({ a, v: u.room && u.room[a.code] })).filter((x) => x.v != null).sort((a, b) => b.v - a.v).slice(0, 6);
    const news = ctx.store.get('news');
    const re = new RegExp(`(?<![\\p{L}])${stemOf(u.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'iu');
    const mentions = news ? news.items.filter((it) => re.test(`${it.title} ${it.desc || ''}`)).slice(0, 6) : [];
    fill(panel,
      h('div', {},
        h('h2', {}, u.name),
        h('p', { class: 'sub' }, `${u.city ? 'State city' : 'Municipality'} · ${r ? r.name : 'no statistical region'}`),
        h('div', { class: 'btn-row' },
          h('button', { type: 'button', class: 'btn btn--primary', onclick: () => ctx.open('advisor', { context: { kind: 'municipality', id: u.id, label: u.name } }) }, `Ask the advisor about ${u.name}`),
          h('button', { type: 'button', class: 'btn', onclick: () => ctx.open('advisor', { context: { kind: 'municipality', id: u.id, label: u.name }, draft: `Which business would you start in ${u.name}, and how? Give me three options with the numbers behind them.` }) }, 'Ideas for here'))),
      h('dl', { class: 'kv' },
        h('dt', {}, 'Residents'), h('dd', {}, num(u.pop), h('small', {}, u.popChange == null ? '' : `${u.popChange > 0 ? '+' : ''}${num(u.popChange, 1)}% in a year`)),
        h('dt', {}, 'Households'), h('dd', {}, u.households ? num(u.households) : '—', h('small', {}, u.hhSize ? `${num(u.hhSize, 1)} people each` : 'not available')),
        h('dt', {}, 'Average gross wage'), h('dd', {}, eur(u.wage), h('small', {}, `Latvia ${eur(d.national.wage)}`)),
        h('dt', {}, 'Unemployment'), h('dd', {}, pct(u.unempRate), h('small', {}, `Latvia ${pct(d.national.unempRate)}`)),
        h('dt', {}, 'Businesses per 1,000 residents'), h('dd', {}, num(u.entPer1000, 1), h('small', {}, `Latvia ${num(d.national.entPer1000, 1)}`))),
      room.length ? h('div', { class: 'pane-sec' }, h('h3', {}, 'Most room for a new business here'),
        h('ol', { class: 'rank' }, room.map((x, i) => h('li', {}, h('button', { type: 'button', onclick: () => { ui.metric = 'room'; ui.activity = x.a.code; remember(); render(); } },
          h('span', { class: 'n' }, String(i + 1)), h('span', {}, x.a.label), h('span', { class: 'v' }, x.v >= 5 ? '5×+' : `${num(x.v, 1)}×`)))))) : null,
      u.gaps.length ? h('div', { class: 'pane-sec' }, h('h3', {}, 'What is missing here'),
        cmpRows(u.gaps.map((g) => ({ label: g.label, v: g.actual, ref: g.expected })), (r0) => `${r0.v} (typical ${r0.ref})`),
        h('p', { class: 'cmp-key' }, h('i', { class: 'kf' }), 'businesses here', h('i', { class: 'kt' }), 'a typical municipality of this size')) : h('p', { class: 'quiet' }, 'No kind of business is clearly missing here.'),
      u.strengths.length ? h('div', { class: 'pane-sec' }, h('h3', {}, 'Strong here'),
        cmpRows(u.strengths.map((g) => ({ label: g.label, v: g.actual, ref: g.expected })), (r0) => `${r0.v} (typical ${r0.ref})`)) : null,
      work.length ? h('div', { class: 'pane-sec' }, h('h3', {}, 'What people here work in'),
        cmpRows(work, (r0) => `${num(r0.v, 0)}%`),
        h('p', { class: 'cmp-key' }, h('i', { class: 'kf' }), 'share of working residents', h('i', { class: 'kt' }), 'Latvia')) : null,
      h('div', { class: 'pane-sec' }, h('h3', {}, 'In the news'),
        mentions.length ? h('ul', { class: 'mini-news' }, mentions.map((it) => h('li', { 'data-impact': it.analysis.impact },
          safeHref(it.link) ? h('a', { href: it.link, target: '_blank', rel: 'noopener noreferrer' }, it.title) : it.title,
          h('span', { class: 'm' }, `${it.source}${it.at ? `, ${timeAgo(it.at)}` : ''} · ${it.analysis.impact} impact`))))
          : h('p', { class: 'quiet' }, news ? 'Not in today’s headlines.' : 'Loading headlines…')));
  }

  function drawPanel() {
    const d = data();
    if (!ui.picked) {
      fill(panel, h('p', { class: 'lead' }, 'Pick a place on the map to see its numbers, what is missing there and what people work in. Then ask the advisor what to start there.'),
        h('p', { class: 'quiet' }, 'Colour by “Room for a new business” and choose an activity to see where it has the least competition for its size.'));
      return;
    }
    if (ui.picked.startsWith('LV0')) { const r = regionOf(d, ui.picked); if (r) { regionPanel(d, r); return; } }
    const u = unitOf(d, ui.picked);
    if (u) unitPanel(d, u);
  }

  function pick(id) {
    const d = data();
    const u = unitOf(d, id);
    ui.picked = byRegion() && u ? u.region : id;
    remember();
    if (map) map.pick(ui.picked && ui.picked.startsWith('LV0') ? d.units.filter((x) => x.region === ui.picked).map((x) => x.id) : ui.picked);
    drawPanel();
    // In a narrow window the panel sits under the map: bring it into view.
    if (panel.offsetTop > mapCol.offsetTop + 40) body.scrollTo({ top: panel.offsetTop - 8, behavior: 'smooth' });
  }

  function render() {
    const d = data();
    if (!d) { fill(mapCol, h('p', { class: 'empty' }, ctx.store.error('latvia') || 'Loading the map of Latvia…')); return; }
    if (!d.ready) { fill(mapCol, h('p', { class: 'empty' }, d.error ? `The statistics could not be downloaded: ${d.error}` : 'Downloading municipality borders and statistics for the first time…')); return; }
    if (ui.picked) ui.picked = resolve(ui.picked);
    drawTools(d);
    drawMap(d);
    drawPanel();
  }

  const offs = [ctx.store.on('latvia', render), ctx.store.on('news', () => { if (data()) drawPanel(); }), ctx.store.on('vault', () => { if (data() && map) paint(data()); })];
  ctx.store.ensure('latvia');
  ctx.store.ensure('news');
  render();
  return {
    params(p) { if (p.select && data()) { ui.level = 'units'; render(); pick(resolve(p.select)); } else if (p.select) ui.picked = p.select; },
    unmount() { offs.forEach((off) => off()); },
  };
}
