// World: every country coloured by what it lacks, its work, production,
// farming, trade, business climate or today's news mood. Pick a country to see
// its signals, numbers and headlines, and talk it through with the advisor.

import { h, fill, num, compact, timeAgo, safeHref, getJson, post, plural, cmpRows } from '../util.js';
import { createMap, quantiles, diverging, legend } from '../mapview.js';

const KEY = 'vaultos.world';
const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } })();
const detailCache = new Map();

function layersFor(indicators) {
  const count = (kinds) => (c) => (c.signals ? c.signals.filter((x) => kinds.includes(x.kind)).length : null);
  return [
    { key: 'lacks', group: 'What it lacks', label: 'What it lacks or must buy abroad', unit: 'signals', count: count(['lacks', 'needs']) },
    { key: 'strong', group: 'What it lacks', label: 'What it is strong at', unit: 'signals', count: count(['strong']) },
    ...indicators.map((i) => ({ key: i.key, group: i.group, label: i.label, unit: i.unit, digits: i.digits, value: (c) => (c.values[i.key] ? c.values[i.key].v : null), year: (c) => c.values[i.key] && c.values[i.key].year })),
    { key: 'mood', group: 'News', label: 'News mood today', unit: '', mood: true },
  ];
}

const fmtVal = (layer, v) => (v == null ? 'no data' : layer.unit === 'people' || layer.unit.startsWith('US$') ? compact(v) : num(v, layer.digits ? 1 : 0));

function splitBar(title, parts, year) {
  const known = parts.filter((p) => p.v != null);
  if (!known.length) return null;
  const total = known.reduce((t, p) => t + p.v, 0) || 1;
  return h('div', { class: 'pane-sec' },
    h('h3', {}, title, year ? h('span', { class: 'quiet' }, ` (${year})`) : null),
    h('div', { class: 'split', role: 'img', 'aria-label': known.map((p) => `${p.label} ${Math.round(p.v)}%`).join(', ') },
      known.map((p) => h('span', { class: p.c, style: `flex:${p.v / total}` }))),
    h('ul', { class: 'split-key' }, known.map((p) => h('li', {}, h('i', { class: p.c }), `${p.label} ${Math.round(p.v)}%`))));
}

// What people do for a living: the share of workers in each ISCO-08 major
// group, with a tick at what is typical for countries with similar income.
function professions(w, c) {
  const occ = w.indicators.filter((i) => i.group === 'Professions' && c.values[i.key]);
  if (!occ.length) return null;
  const med = (w.medians && w.medians[c.income]) || {};
  const rows = occ.map((i) => ({ label: i.label, v: c.values[i.key].v, ref: med[i.key] }));
  return h('div', { class: 'pane-sec' },
    h('h3', {}, 'What people do for a living', h('span', { class: 'quiet' }, ` (${c.values[occ[0].key].year})`)),
    cmpRows(rows, (r) => `${num(r.v, 0)}%${Number.isFinite(r.ref) ? ` (typical ${num(r.ref, 0)}%)` : ''}`),
    h('p', { class: 'cmp-key' }, h('i', { class: 'kf' }), 'share of workers', h('i', { class: 'kt' }), c.income ? `typical for ${c.income.toLowerCase()} countries` : 'typical'),
    h('p', { class: 'src' }, 'ILOSTAT, employment by occupation (ISCO-08 major groups); armed forces and unclassified jobs are left out.'));
}

// Trade in goods by product group (UN Comtrade): the five largest and five
// smallest exports and imports, and what it buys far more of than it sells.
const usd = (v) => `$${compact(v)}`;
function tradeBlock(t) {
  if (!t) return null;
  const head = (year) => h('h3', {}, 'What it sells and buys abroad', year ? h('span', { class: 'quiet' }, ` (${year})`) : null);
  if (t.loading) return h('div', { class: 'pane-sec' }, head(), h('p', { class: 'quiet' }, 'Reading UN Comtrade… the first time for a country takes a few seconds.'));
  if (t.error) return h('div', { class: 'pane-sec' }, head(), h('p', { class: 'quiet' }, t.error));
  if (t.none) return h('div', { class: 'pane-sec' }, head(), h('p', { class: 'quiet' }, t.none));
  const list = (rows, val) => h('ol', { class: 'trade-list' }, rows.map((r) => h('li', {}, h('span', {}, r.name), h('span', { class: 'v' }, val(r)))));
  const share = (r) => `${usd(r.value)} · ${num(r.share, r.share < 1 ? 1 : 0)}%`;
  return h('div', { class: 'pane-sec' },
    head(t.year),
    h('div', { class: 'trade-grid' },
      h('div', {}, h('h4', {}, `Top 5 exports, of ${usd(t.exports.total)}`), list(t.exports.top, share)),
      h('div', {}, h('h4', {}, `Top 5 imports, of ${usd(t.imports.total)}`), list(t.imports.top, share)),
      h('div', {}, h('h4', {}, 'Smallest 5 exports'), list(t.exports.bottom, share)),
      h('div', {}, h('h4', {}, 'Smallest 5 imports'), list(t.imports.bottom, share))),
    t.gaps.length ? h('div', {}, h('h4', {}, 'Buys far more than it sells'), list(t.gaps, (g) => `buys ${usd(g.imports)}, sells ${usd(g.exports)}`)) : null,
    h('p', { class: 'src' }, `${t.source}. Goods only; services are not counted. Product groups are the 97 chapters of the Harmonized System.`));
}

function signalList(title, list, cls) {
  if (!list.length) return null;
  return h('div', { class: 'pane-sec' }, h('h3', {}, title),
    h('ul', { class: `sig ${cls || ''}` }, list.map((x) => h('li', {}, x.text, x.year ? h('small', {}, ` (${x.year})`) : null))));
}

function newsList(items) {
  if (!items.length) return h('p', { class: 'quiet' }, 'No recent headlines found.');
  return h('ul', { class: 'mini-news' }, items.slice(0, 12).map((it) => {
    const a = it.analysis || {};
    const href = safeHref(it.link);
    return h('li', { 'data-impact': a.impact },
      href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, it.title) : it.title,
      h('span', { class: 'm' },
        `${it.source}${it.at ? `, ${timeAgo(it.at)}` : ''} · ${a.impact || 'neutral'} impact${a.method === 'claude' ? '' : ' (keyword guess)'}`,
        a.scale ? ` · ${a.scale}` : '', a.public ? ` · affects ${a.public}` : ''),
      a.why ? h('span', { class: 'm' }, a.why) : null);
  }));
}

// The European countries that have a regions map (Eurostat), loaded once.
const regionCountries = new Set();
getJson('/api/regions/countries').then((cs) => { for (const c of cs) regionCountries.add(c.iso3); }).catch(() => {});

export function mountWorld(body, ctx, params = {}) {
  const ui = { layer: saved.layer || 'lacks', picked: params.select || saved.picked || null, detail: null, busy: '' };
  let map = null;
  let mapFor = null;
  const remember = () => { try { localStorage.setItem(KEY, JSON.stringify({ layer: ui.layer, picked: ui.picked })); } catch { /* not kept */ } };

  const tools = h('div', { class: 'app-tools' });
  const mapCol = h('div');
  const panel = h('aside', { class: 'panel', 'aria-live': 'polite' });
  fill(body, tools, h('div', { class: 'split-view' }, mapCol, panel));

  function data() { return ctx.store.get('world'); }

  function layerOf(w) { return layersFor(w.indicators).find((l) => l.key === ui.layer) || layersFor(w.indicators)[0]; }

  function classify(w, layer) {
    if (layer.mood) return { cls: (id) => (w.mood[id] ? diverging(w.mood[id].score) : null), labels: ['mostly bad', 'more bad', 'mixed', 'more good', 'mostly good'], kind: 'div' };
    if (layer.count) {
      const cls = (id) => { const c = w.countries[id]; if (!c) return null; const n = layer.count(c); return `q${Math.min(4, n)}`; };
      return { cls, labels: ['0', '1', '2', '3', '4+'], kind: 'seq' };
    }
    const q = quantiles(Object.values(w.countries).map((c) => layer.value(c)));
    const labels = q.breaks.length ? [`< ${fmtVal(layer, q.breaks[0])}`, `${fmtVal(layer, q.breaks[0])}+`, `${fmtVal(layer, q.breaks[1])}+`, `${fmtVal(layer, q.breaks[2])}+`, `${fmtVal(layer, q.breaks[3])}+`] : [];
    return { cls: (id) => { const c = w.countries[id]; return c ? q.cls(layer.value(c)) : null; }, labels, kind: 'seq' };
  }

  function drawTools(w) {
    const layers = layersFor(w.indicators);
    const groups = [...new Set(layers.map((l) => l.group))];
    const names = w.geo.items.map((c) => c.name).sort((a, b) => a.localeCompare(b));
    const search = h('input', { type: 'search', list: 'world-countries', placeholder: 'Find a country', 'aria-label': 'Find a country' });
    search.addEventListener('change', () => {
      const c = w.geo.items.find((x) => x.name.toLowerCase() === search.value.trim().toLowerCase());
      if (c) { pick(c.id, true); search.value = ''; }
    });
    fill(tools,
      h('label', {}, 'Colour by',
        h('select', { onchange: (e) => { ui.layer = e.target.value; remember(); paint(); } },
          groups.map((g) => h('optgroup', { label: g }, layers.filter((l) => l.group === g).map((l) => h('option', { value: l.key, selected: l.key === ui.layer }, l.label)))))),
      search,
      h('datalist', { id: 'world-countries' }, names.map((n) => h('option', { value: n }))),
      h('span', { class: 'spacer' }),
      w.refreshing ? h('span', { class: 'quiet' }, 'Updating data…') : null);
  }

  function tooltipFor(id) {
    const w = data();
    const layer = layerOf(w);
    const c = w.countries[id];
    const name = (w.geo.items.find((x) => x.id === id) || {}).name || id;
    if (layer.mood) {
      const m = w.mood[id];
      return [h('b', {}, name), m ? `${plural(m.n, 'headline')}: ${m.negative} negative, ${m.positive} positive` : 'Not in today’s headlines'];
    }
    if (!c) return [h('b', {}, name), 'No World Bank data'];
    if (layer.count) return [h('b', {}, name), `${layer.count(c)} ${layer.key === 'lacks' ? 'things it lacks or buys abroad' : 'strengths'}`];
    const v = layer.value(c);
    return [h('b', {}, name), v == null ? 'No data' : `${layer.label}: ${fmtVal(layer, v)} ${layer.unit} (${layer.year(c)})`];
  }

  function paint() {
    const w = data();
    if (!map || !w) return;
    const layer = layerOf(w);
    const c = classify(w, layer);
    map.paint(c.cls);
    const old = mapCol.querySelector('.scale');
    const lg = legend({ title: layer.mood ? 'News mood: share of today’s headlines that are good or bad news' : `${layer.label}${layer.unit && !layer.count ? `, ${layer.unit}` : ''}`, kind: c.kind, labels: c.labels, noData: layer.mood ? 'Not in the news' : 'No data' });
    if (old) old.replaceWith(lg); else mapCol.append(lg);
  }

  function drawMap(w) {
    if (mapFor === w.geo) { paint(); return; }
    mapFor = w.geo;
    map = createMap({ width: w.geo.width, height: w.geo.height, items: w.geo.items, label: 'World map', zoom: true, onPick: (id) => pick(id), tooltip: tooltipFor });
    fill(mapCol, map.el,
      h('p', { class: 'src' }, `Sources: ${w.sources.join('; ')}. “What it lacks” and “strong at” are worked out from these numbers and compared with countries of similar income — signals to look into, not advice. News mood counts today’s headlines that name the country.`));
    paint();
    if (ui.picked) { map.pick(ui.picked); map.zoomTo(ui.picked); }
  }

  async function loadDetail(id, fresh = false) {
    if (!fresh && detailCache.has(id) && Date.now() - detailCache.get(id).at < 5 * 60e3) return detailCache.get(id).v;
    const v = await getJson(`/api/world/country?id=${encodeURIComponent(id)}`);
    detailCache.set(id, { at: Date.now(), v });
    return v;
  }

  function drawPanel() {
    const w = data();
    const id = ui.picked;
    if (!id) {
      fill(panel, h('p', { class: 'lead' }, 'Pick a country on the map to see what it lacks, what it is strong at, what people work in and do for a living, and today’s headlines about it.'),
        h('p', { class: 'quiet' }, 'Scroll to zoom, drag to move, or type a name above.'));
      return;
    }
    const c = w.countries[id];
    const name = (w.geo.items.find((x) => x.id === id) || {}).name || (c && c.name) || id;
    const v = (k) => (c && c.values[k] ? c.values[k].v : null);
    const y = (k) => (c && c.values[k] ? c.values[k].year : null);
    const sig = (kinds) => (c ? c.signals.filter((x) => kinds.includes(x.kind)) : []);
    const d = ui.detail && ui.detail.id === id ? ui.detail : null;
    const mood = w.mood[id];
    fill(panel,
      h('div', {},
        h('h2', {}, name),
        h('p', { class: 'sub' }, c ? [c.region, c.income, c.capital ? `capital ${c.capital}` : null].filter(Boolean).join(' · ') : 'No World Bank data for this territory.'),
        h('div', { class: 'btn-row' },
          h('button', { type: 'button', class: 'btn btn--primary', onclick: () => ctx.open('advisor', { context: { kind: 'country', id, label: name } }) }, `Ask the advisor about ${name}`),
          regionCountries.has(id) ? h('button', { type: 'button', class: 'btn', title: 'Its statistical regions on a map, like the Latvia map (Eurostat)', onclick: () => ctx.open(id === 'LVA' ? 'latvia' : 'regions', id === 'LVA' ? {} : { country: id }) }, id === 'LVA' ? 'Open the Latvia map' : 'See its regions') : null)),
      c ? splitBar('What people work in', [
        { label: 'Farming', v: v('jobsAgri'), c: 'c1' }, { label: 'Industry', v: v('jobsInd'), c: 'c2' }, { label: 'Services', v: v('jobsSrv'), c: 'c3' }], y('jobsSrv')) : null,
      c ? professions(w, c) : null,
      c ? splitBar('What the economy makes', [
        { label: 'Farming', v: v('vaAgri'), c: 'c1' }, { label: 'Industry', v: v('vaInd'), c: 'c2' }, { label: 'Services', v: v('vaSrv'), c: 'c3' }], y('vaSrv')) : null,
      ui.trade && ui.trade.id === id ? tradeBlock(ui.trade) : null,
      signalList('What it lacks or buys abroad', sig(['lacks', 'needs']), 'sig--lacks'),
      signalList('What it is strong at', sig(['strong']), 'sig--strong'),
      signalList('People and work', sig(['people'])),
      c ? h('div', { class: 'pane-sec' }, h('h3', {}, 'Key numbers'),
        h('dl', { class: 'kv' }, w.indicators.filter((i) => i.group !== 'Professions' && c.values[i.key]).flatMap((i) => [
          h('dt', {}, i.label),
          h('dd', {}, `${fmtVal(i, c.values[i.key].v)} ${i.unit === 'people' ? '' : i.unit}`, h('small', {}, String(c.values[i.key].year)))]))) : null,
      h('div', { class: 'pane-sec' },
        h('h3', {}, 'Headlines now'),
        mood ? h('p', { class: 'quiet', style: 'margin:0 0 6px' }, `${plural(mood.n, 'headline')} in your news feeds name it today: ${mood.negative} negative, ${mood.neutral} neutral, ${mood.positive} positive.`) : null,
        d ? newsList(d.items) : h('p', { class: 'quiet' }, ui.busy === 'detail' ? 'Reading headlines…' : 'Could not read headlines.'),
        d && d.items.length ? h('div', { class: 'btn-row' },
          h('button', { type: 'button', class: 'btn', disabled: ui.busy === 'rate', title: 'One Claude request: social impact, how far it reaches, who is affected', onclick: () => rate(id) }, ui.busy === 'rate' ? 'Rating…' : 'Rate these with Claude')) : null));
  }

  async function rate(id) {
    ui.busy = 'rate';
    drawPanel();
    try {
      const out = await post('/api/news/analyze', { country: id });
      ui.detail = await loadDetail(id, true);
      ctx.notify({ title: out.analyzed ? `Claude rated ${plural(out.analyzed, 'headline')}` : 'These headlines were already rated', kind: 'done' });
    } catch (e) {
      ctx.notify({ title: 'Rating failed', body: e.message, kind: 'error' });
    }
    ui.busy = '';
    drawPanel();
  }

  async function loadTrade(id) {
    if (ui.trade && ui.trade.id === id && !ui.trade.error) return;
    ui.trade = { id, loading: true };
    try {
      const t = await getJson(`/api/world/trade?id=${encodeURIComponent(id)}`);
      ui.trade = { id, ...t };
    } catch (e) {
      ui.trade = { id, error: e.message };
    }
    if (ui.picked === id) drawPanel();
  }

  async function pick(id, zoomIn) {
    ui.picked = id;
    remember();
    if (map) { map.pick(id); if (zoomIn) map.zoomTo(id); }
    ui.detail = null;
    ui.busy = 'detail';
    loadTrade(id);
    drawPanel();
    if (panel.offsetTop > mapCol.offsetTop + 40) body.scrollTo({ top: panel.offsetTop - 8, behavior: 'smooth' });
    try { ui.detail = await loadDetail(id); } catch { ui.detail = null; }
    if (ui.picked === id) { ui.busy = ''; drawPanel(); }
  }

  function render() {
    const w = data();
    if (!w) { fill(panel); fill(mapCol, h('p', { class: 'empty' }, ctx.store.error('world') || 'Loading the world map…')); return; }
    if (!w.ready) { fill(mapCol, h('p', { class: 'empty' }, w.error ? `The world data could not be downloaded: ${w.error}` : 'Downloading country borders and World Bank data for the first time…')); return; }
    drawTools(w);
    drawMap(w);
    if (ui.picked && !ui.detail && ui.busy !== 'detail') pick(ui.picked);
    else drawPanel();
  }

  const off = ctx.store.on('world', render);
  ctx.store.ensure('world');
  render();
  return {
    params(p) { if (p.select) pick(p.select, true); },
    unmount() { off(); },
  };
}
