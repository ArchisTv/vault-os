// Regions: a European country's statistical regions, like the Latvia map —
// residents and their change, income per person against the EU average,
// unemployment, and what people work in, from Eurostat. Pick a region to see
// what stands out against the rest of the country, then ask the advisor.

import { h, fill, num, compact, getJson, cmpRows } from '../util.js';
import { createMap, quantiles, legend } from '../mapview.js';

const KEY = 'vaultos.regions';
const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } })();
const signed = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)}%`;

function metricsFor(d) {
  const base = [
    { key: 'gdp', label: 'Income per person, EU average = 100', value: (r) => (r.gdp ? r.gdp.v : null), fmt: (v) => String(Math.round(v)) },
    { key: 'unemp', label: 'Unemployment, % of the workforce', value: (r) => (r.unemp ? r.unemp.v : null), fmt: (v) => `${v.toFixed(1)}%` },
    { key: 'pop', label: 'Residents', value: (r) => r.pop, fmt: (v) => compact(v) },
    { key: 'popChange', label: 'Population change in a year', value: (r) => r.popChange, fmt: signed, diverging: true },
  ];
  const jobs = Object.entries(d.sectors || {}).map(([code, label]) => ({ key: `job:${code}`, label: `Jobs in ${label.toLowerCase()}, % of jobs`, short: label, value: (r) => (r.jobs && r.jobs.shares[code] !== undefined ? r.jobs.shares[code] : null), fmt: (v) => `${v.toFixed(0)}%` }));
  return base.concat(jobs).filter((m) => d.regions.some((r) => m.value(r) !== null));
}

// Population change: falling (red) … growing (blue), around zero.
const changeClass = (v) => (!Number.isFinite(v) ? null : v <= -1 ? 'd0' : v < -0.25 ? 'd1' : v <= 0.25 ? 'd2' : v < 1 ? 'd3' : 'd4');

export function mountRegions(body, ctx, params = {}) {
  const ui = { country: params.country || saved.country || 'LVA', metric: saved.metric || 'gdp', picked: null, data: null, error: '', countries: null };
  const remember = () => { try { localStorage.setItem(KEY, JSON.stringify({ country: ui.country, metric: ui.metric })); } catch { /* not kept */ } };
  const tools = h('div', { class: 'app-tools' });
  const mapCol = h('div');
  const panel = h('aside', { class: 'panel', 'aria-live': 'polite' });
  fill(body, tools, h('div', { class: 'split-view' }, mapCol, panel));
  let map = null;

  function metric() {
    const ms = metricsFor(ui.data);
    return ms.find((m) => m.key === ui.metric) || ms[0];
  }

  function drawTools() {
    const d = ui.data;
    const ms = d && !d.none ? metricsFor(d) : [];
    fill(tools,
      h('label', {}, 'Country',
        h('select', { onchange: (e) => { load(e.target.value); } },
          (ui.countries || [{ iso3: ui.country, name: ui.country }]).map((c) => h('option', { value: c.iso3, selected: c.iso3 === ui.country }, c.name)))),
      ms.length ? h('label', {}, 'Colour by',
        h('select', { onchange: (e) => { ui.metric = e.target.value; remember(); paint(); drawPanel(); } },
          ms.map((m) => h('option', { value: m.key, selected: m.key === metric().key }, m.label)))) : null,
      h('span', { class: 'spacer' }),
      d && !d.none ? h('span', { class: 'quiet' }, `${d.regions.length} ${d.levelText}`) : null);
  }

  function tooltip(id) {
    const r = ui.data.regions.find((x) => x.id === id);
    if (!r) return [id];
    const m = metric();
    const v = m.value(r);
    return [h('b', {}, r.name), v === null ? 'No data' : `${m.short || m.label}: ${m.fmt(v)}`];
  }

  function paint() {
    if (!map || !ui.data) return;
    const m = metric();
    const byId = new Map(ui.data.regions.map((r) => [r.id, m.value(r)]));
    let cls;
    let labels;
    let kind = 'seq';
    if (m.diverging) {
      cls = (id) => changeClass(byId.get(id));
      labels = ['−1% or less', 'falling', 'about the same', 'growing', '+1% or more'];
      kind = 'div';
    } else {
      const q = quantiles([...byId.values()]);
      cls = (id) => q.cls(byId.get(id));
      labels = q.breaks.length ? [`< ${m.fmt(q.breaks[0])}`, ...q.breaks.map((b) => `${m.fmt(b)}+`)] : [];
    }
    map.paint(cls);
    const lg = legend({ title: m.label, kind, labels, noData: 'No data' });
    const old = mapCol.querySelector('.scale');
    if (old) old.replaceWith(lg); else map.el.after(lg);
  }

  function drawMap() {
    const d = ui.data;
    if (!d) { fill(mapCol, h('p', { class: 'empty' }, ui.error || 'Reading Eurostat…')); return; }
    if (d.none) { fill(mapCol, h('p', { class: 'empty' }, d.none)); return; }
    map = createMap({ width: d.geo.width, height: d.geo.height, items: d.geo.items, label: `Map of the regions of ${d.name}`, zoom: true, onPick: (id) => pick(id), tooltip });
    const off = d.regions.filter((r) => r.offMap);
    fill(mapCol, map.el,
      off.length ? h('p', { class: 'quiet' }, 'Not on the map (far away): ', off.map((r, i) => [i ? ', ' : '', h('button', { type: 'button', class: 'linkish', onclick: () => pick(r.id) }, r.name)])) : null,
      d.iso3 === 'LVA' ? h('p', { class: 'note' }, 'Latvia has its own, finer map of all 43 local governments, with room for a new business in each. ',
        h('button', { type: 'button', class: 'btn', onclick: () => ctx.open('latvia', {}) }, 'Open the Latvia map')) : null,
      h('p', { class: 'src' }, `${d.sources.join('. ')}. Income per person is GDP per inhabitant in purchasing power standards, as a share of the EU average; it says how well off a region is, not what people earn.`));
    paint();
    if (ui.picked) map.pick(ui.picked);
  }

  function drawPanel() {
    const d = ui.data;
    if (!d || d.none) { fill(panel); return; }
    const r = d.regions.find((x) => x.id === ui.picked);
    if (!r) {
      const m = metric();
      const ranked = d.regions.filter((x) => m.value(x) !== null).sort((a, b) => m.value(b) - m.value(a));
      fill(panel,
        h('h2', {}, d.name),
        h('p', { class: 'sub' }, `${d.regions.length} ${d.levelText}`),
        h('div', { class: 'pane-sec' }, h('h3', {}, m.label),
          h('ol', { class: 'rank' }, ranked.map((x, i) => h('li', {}, h('button', { type: 'button', onclick: () => pick(x.id) }, h('span', { class: 'n' }, String(i + 1)), h('span', {}, x.name), h('span', { class: 'v' }, m.fmt(m.value(x)))))))),
        h('p', { class: 'quiet' }, 'Pick a region on the map or in the list.'));
      return;
    }
    const n = d.national;
    const kv = (label, v, sub) => [h('dt', {}, label), h('dd', {}, v, sub ? h('small', {}, sub) : null)];
    const jobRows = r.jobs ? Object.entries(d.sectors).filter(([code]) => r.jobs.shares[code] !== undefined).map(([code, label]) => ({ label, v: r.jobs.shares[code], ref: n.jobs ? n.jobs.shares[code] : undefined })) : [];
    fill(panel,
      h('div', {},
        h('h2', {}, r.name),
        h('p', { class: 'sub' }, `${r.id} · ${d.name}`),
        h('div', { class: 'btn-row' },
          h('button', { type: 'button', class: 'btn btn--primary', onclick: () => ctx.open('advisor', { context: { kind: 'eu-region', id: `${d.iso3}:${r.id}`, label: `${r.name} (${d.name})` } }) }, `Ask the advisor about ${r.name}`),
          h('button', { type: 'button', class: 'btn', onclick: () => { ui.picked = null; if (map) map.pick(null); drawPanel(); } }, 'All regions'))),
      h('dl', { class: 'kv' },
        kv('Residents', r.pop !== null ? num(r.pop) : '—', r.popChange !== null ? `${signed(r.popChange)} in a year (${r.popYear})` : null),
        kv('Income per person', r.gdp ? `${Math.round(r.gdp.v)}% of EU avg.` : '—', n.gdp ? `${d.name} ${Math.round(n.gdp.v)}% (${r.gdp ? r.gdp.year : n.gdp.year})` : null),
        r.unemp || n.unemp ? kv('Unemployment', r.unemp ? `${r.unemp.v.toFixed(1)}%` : 'no regional figure', n.unemp ? `${d.name} ${n.unemp.v.toFixed(1)}%` : null) : null),
      r.notes.length ? h('div', { class: 'pane-sec' }, h('h3', {}, 'What stands out'),
        h('ul', { class: 'sig' }, r.notes.map((x) => h('li', { class: x.kind === 'lacks' ? 'sig--lacks' : x.kind === 'strong' ? 'sig--strong' : null }, x.text)))) : null,
      r.fewer.length ? h('div', { class: 'pane-sec' }, h('h3', {}, 'Fewer jobs than in the country as a whole'),
        cmpRows(r.fewer.map((x) => ({ label: x.label, v: x.share, ref: x.country })), (x) => `${x.v.toFixed(0)}% (country ${x.ref.toFixed(0)}%)`)) : null,
      r.more.length ? h('div', { class: 'pane-sec' }, h('h3', {}, 'More jobs than in the country as a whole'),
        cmpRows(r.more.map((x) => ({ label: x.label, v: x.share, ref: x.country })), (x) => `${x.v.toFixed(0)}% (country ${x.ref.toFixed(0)}%)`)) : null,
      jobRows.length ? h('div', { class: 'pane-sec' }, h('h3', {}, `What people work in (${r.jobs.year})`),
        cmpRows(jobRows, (x) => `${x.v.toFixed(0)}%`),
        h('p', { class: 'cmp-key' }, h('i', { class: 'kf' }), 'share of jobs here', h('i', { class: 'kt' }), d.name)) : null);
    if (panel.offsetTop > mapCol.offsetTop + 40) body.scrollTo({ top: panel.offsetTop - 8, behavior: 'smooth' });
  }

  function pick(id) {
    ui.picked = id;
    if (map) map.pick(id);
    drawPanel();
  }

  async function load(iso3) {
    ui.country = iso3;
    ui.data = null;
    ui.picked = null;
    ui.error = '';
    remember();
    drawTools();
    drawMap();
    drawPanel();
    try {
      const d = await getJson(`/api/regions?id=${encodeURIComponent(iso3)}`);
      if (ui.country !== iso3) return;
      ui.data = d;
    } catch (e) {
      ui.error = e.message;
    }
    drawTools();
    drawMap();
    drawPanel();
  }

  getJson('/api/regions/countries').then((cs) => { ui.countries = cs; drawTools(); }).catch(() => {});
  load(ui.country);
  return {
    params(p) { if (p.country && p.country !== ui.country) load(p.country); },
    unmount() {},
  };
}
