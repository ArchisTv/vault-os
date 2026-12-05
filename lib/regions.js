'use strict';
// Regions of European countries, like the Latvia map: the EU's statistical
// regions (NUTS 2024) with their population and its change, income per person
// against the EU average, unemployment, and what people work in, from Eurostat.
// A country with fewer than four large (NUTS 2) regions is shown by its smaller
// (NUTS 3) regions, which have fewer figures (no unemployment).
// Covers the EU, EFTA and candidate countries — the countries Eurostat maps.

const fs = require('fs');
const path = require('path');
const { fetchJson, readJson, writeJson, ageMs, median } = require('./fetchutil');
const { localProjection, toSvg } = require('./geo');

const GISCO = (lv) => `https://gisco-services.ec.europa.eu/distribution/v2/nuts/geojson/NUTS_RG_20M_2024_4326_LEVL_${lv}.geojson`;
const ES = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/';
const DATASETS = {
  2: {
    pop: { q: 'demo_r_d2jan?format=JSON&lang=EN&sex=T&age=TOTAL&unit=NR&sinceTimePeriod=2021', table: 'demo_r_d2jan' },
    gdp: { q: 'nama_10r_2gdp?format=JSON&lang=EN&unit=PPS_HAB_EU27_2020&sinceTimePeriod=2020', table: 'nama_10r_2gdp' },
    unemp: { q: 'lfst_r_lfu3rt?format=JSON&lang=EN&sex=T&age=Y15-74&isced11=TOTAL&unit=PC&sinceTimePeriod=2021', table: 'lfst_r_lfu3rt' },
    jobs: { q: 'lfst_r_lfe2en2?format=JSON&lang=EN&sex=T&age=Y15-74&unit=THS_PER&sinceTimePeriod=2022', table: 'lfst_r_lfe2en2' },
  },
  3: {
    pop: { q: 'demo_r_pjanaggr3?format=JSON&lang=EN&sex=T&age=TOTAL&unit=NR&sinceTimePeriod=2021', table: 'demo_r_pjanaggr3' },
    gdp: { q: 'nama_10r_3gdp?format=JSON&lang=EN&unit=PPS_HAB_EU27_2020&sinceTimePeriod=2020', table: 'nama_10r_3gdp' },
    jobs: { q: 'nama_10r_3empers?format=JSON&lang=EN&wstatus=EMP&unit=THS&sinceTimePeriod=2020', table: 'nama_10r_3empers' },
  },
};
const SECTORS = {
  2: { A: 'Farming, forestry, fishing', 'B-E': 'Industry', F: 'Construction', 'G-I': 'Trade, transport, hotels, food', J: 'Information and communication', K: 'Finance and insurance', L: 'Real estate', M_N: 'Professional and support services', 'O-Q': 'Public services, education, health', 'R-U': 'Arts, recreation, other services' },
  3: { A: 'Farming, forestry, fishing', 'B-E': 'Industry', F: 'Construction', 'G-J': 'Trade, transport, hotels, food, ICT', 'K-N': 'Finance, real estate, professional services', 'O-U': 'Public and other services' },
};
// Far-away parts kept in the figures but left off the map (they would shrink the rest).
const OFF_MAP = /^(FRY|ES70|PT20|PT30|NO0B)/;

// JSON-stat 2.0 → value(code per dimension) and the latest year with a value.
function decode(js) {
  const ids = js.id;
  const sizes = js.size;
  const pos = ids.map((d) => js.dimension[d].category.index);
  const stride = ids.map((_, i) => sizes.slice(i + 1).reduce((a, b) => a * b, 1));
  const years = Object.keys(js.dimension.time.category.index).sort().reverse();
  const value = (want) => {
    let k = 0;
    for (let i = 0; i < ids.length; i++) {
      const code = want[ids[i]] !== undefined ? want[ids[i]] : Object.keys(pos[i])[0];
      const p = pos[i][code];
      if (p === undefined) return null;
      k += p * stride[i];
    }
    const v = js.value[k];
    return v === undefined || v === null ? null : v;
  };
  const latest = (want) => {
    for (const time of years) { const v = value({ ...want, time }); if (v !== null) return { v, year: Number(time) }; }
    return null;
  };
  return { value, latest, years };
}

class Regions {
  constructor({ dataDir, log }) {
    this.dir = path.join(dataDir, 'regions');
    fs.mkdirSync(this.dir, { recursive: true });
    this.log = log;
    this.mem = new Map();
    this.pending = new Map();
  }

  async boundaries(level) {
    if (this.mem.has(`b${level}`)) return this.mem.get(`b${level}`);
    const file = path.join(this.dir, `nuts${level}-2024.geojson`);
    let gj = ageMs(file) < 180 * 864e5 ? readJson(file, null) : null;
    if (!gj) {
      this.log(`regions: downloading EU region borders (GISCO NUTS 2024, level ${level})`);
      gj = await fetchJson(GISCO(level), { timeoutMs: 180000 });
      writeJson(file, gj);
    }
    this.mem.set(`b${level}`, gj);
    return gj;
  }

  async dataset(level, key) {
    const k = `d${level}-${key}`;
    const file = path.join(this.dir, `${key}-${level}.json`);
    const hit = this.mem.get(k);
    if (hit && ageMs(file) < 7 * 864e5) return hit;
    let js = ageMs(file) < 7 * 864e5 ? readJson(file, null) : null;
    if (!js) {
      try {
        js = await fetchJson(ES + DATASETS[level][key].q, { timeoutMs: 180000 });
        writeJson(file, js);
      } catch (e) {
        js = readJson(file, null); // an older copy is better than none
        if (!js) throw e;
      }
    }
    const d = decode(js);
    this.mem.set(k, d);
    return d;
  }

  // The countries that have regions: [{ iso3, cntr, name, regions }].
  async countries() {
    const gj = await this.boundaries(2);
    const by = new Map();
    for (const f of gj.features) {
      const p = f.properties;
      if (!p.ISO3_CODE) continue;
      const c = by.get(p.ISO3_CODE) || { iso3: p.ISO3_CODE, cntr: p.CNTR_CODE, name: p.NAME_ENGL || p.CNTR_CODE, regions: 0 };
      c.regions++;
      by.set(p.ISO3_CODE, c);
    }
    return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  cached(iso3) {
    return readJson(path.join(this.dir, `country-${String(iso3).replace(/[^A-Z]/g, '')}.json`), null);
  }

  async country(iso3) {
    const id = String(iso3).replace(/[^A-Z]/g, '').slice(0, 3);
    const file = path.join(this.dir, `country-${id}.json`);
    const saved = readJson(file, null);
    if (saved && ageMs(file) < 7 * 864e5) return saved;
    if (this.pending.has(id)) return this.pending.get(id);
    const p = this.build(id, file).finally(() => this.pending.delete(id));
    this.pending.set(id, p);
    return p;
  }

  async build(id, file) {
    const l2 = (await this.boundaries(2)).features.filter((f) => f.properties.ISO3_CODE === id);
    if (!l2.length) return { iso3: id, none: 'Eurostat has regional figures for the EU, EFTA and candidate countries only.' };
    const level = l2.length >= 4 ? 2 : 3;
    const feats = level === 2 ? l2 : (await this.boundaries(3)).features.filter((f) => f.properties.ISO3_CODE === id);
    const cntr = feats[0].properties.CNTR_CODE;
    const ds = {};
    for (const key of Object.keys(DATASETS[level])) {
      try { ds[key] = await this.dataset(level, key); } catch (e) { this.log(`regions: ${key} (level ${level}) failed: ${e.message}`); }
    }
    const sectors = SECTORS[level];
    const jobsOf = (geo) => {
      if (!ds.jobs) return null;
      const total = ds.jobs.latest({ geo, nace_r2: 'TOTAL' });
      if (!total || !total.v) return null;
      const shares = {};
      for (const code of Object.keys(sectors)) {
        const v = ds.jobs.value({ geo, nace_r2: code, time: String(total.year) });
        if (v !== null) shares[code] = (v / total.v) * 100;
      }
      return { year: total.year, total: total.v, shares };
    };
    const figures = (geo) => {
      const pop = ds.pop ? ds.pop.latest({ geo }) : null;
      const prev = pop ? ds.pop.value({ geo, time: String(pop.year - 1) }) : null;
      return {
        pop: pop ? pop.v : null,
        popYear: pop ? pop.year : null,
        popChange: pop && prev ? ((pop.v - prev) / prev) * 100 : null,
        gdp: ds.gdp ? ds.gdp.latest({ geo }) : null,
        unemp: ds.unemp ? ds.unemp.latest({ geo }) : null,
        jobs: jobsOf(geo),
      };
    };
    const national = figures(cntr);
    // Small regions have no unemployment figure; the country's comes from the large-region table.
    if (level === 3 && !national.unemp) {
      try { national.unemp = (await this.dataset(2, 'unemp')).latest({ geo: cntr }); } catch { /* left out */ }
    }
    const regions = feats.map((f) => ({ id: f.properties.NUTS_ID, name: f.properties.NAME_LATN || f.properties.NUTS_NAME, offMap: OFF_MAP.test(f.properties.NUTS_ID), ...figures(f.properties.NUTS_ID) }));

    // What stands out in each region, against the country.
    const med = {
      gdp: median(regions.map((r) => r.gdp && r.gdp.v)),
      unemp: median(regions.map((r) => r.unemp && r.unemp.v)),
    };
    for (const r of regions) {
      const notes = [];
      if (r.gdp && national.gdp) notes.push({ kind: r.gdp.v < 0.85 * national.gdp.v ? 'lacks' : r.gdp.v > 1.15 * national.gdp.v ? 'strong' : 'info', text: `Income per person ${Math.round(r.gdp.v)}% of the EU average; the country ${Math.round(national.gdp.v)}% (${r.gdp.year}).` });
      if (r.unemp && national.unemp) notes.push({ kind: r.unemp.v > 1.25 * national.unemp.v ? 'lacks' : r.unemp.v < 0.8 * national.unemp.v ? 'strong' : 'info', text: `Unemployment ${r.unemp.v.toFixed(1)}%; the country ${national.unemp.v.toFixed(1)}% (${r.unemp.year}).` });
      if (r.popChange !== null && Math.abs(r.popChange) >= 0.5) notes.push({ kind: r.popChange < 0 ? 'lacks' : 'strong', text: `Population ${r.popChange > 0 ? 'grew' : 'fell'} ${Math.abs(r.popChange).toFixed(1)}% in a year.` });
      // Jobs: sectors with a clearly smaller or larger share than in the country.
      r.fewer = [];
      r.more = [];
      if (r.jobs && national.jobs) {
        for (const [code, label] of Object.entries(sectors)) {
          const a = r.jobs.shares[code];
          const b = national.jobs.shares[code];
          if (a === undefined || b === undefined || b < 1) continue;
          if (a < 0.7 * b) r.fewer.push({ code, label, share: a, country: b });
          else if (a > 1.4 * b) r.more.push({ code, label, share: a, country: b });
        }
      }
      r.notes = notes;
    }

    const shown = feats.filter((f) => !OFF_MAP.test(f.properties.NUTS_ID));
    const lats = shown.flatMap((f) => (f.geometry.type === 'Polygon' ? f.geometry.coordinates : f.geometry.coordinates.flat()).flat().map((c) => c[1]));
    const midLat = (Math.min(...lats) + Math.max(...lats)) / 2;
    const geo = toSvg(shown.map((f) => ({ id: f.properties.NUTS_ID, name: f.properties.NAME_LATN || f.properties.NUTS_NAME, geometry: f.geometry })), { project: localProjection(midLat), width: 900, tol: 0.5, minArea: 0.8 });
    const out = {
      iso3: id,
      cntr,
      name: feats[0].properties.NAME_ENGL || cntr,
      level,
      levelText: level === 2 ? 'large regions (NUTS 2)' : 'small regions (NUTS 3)',
      updatedAt: Date.now(),
      sectors,
      national,
      median: med,
      regions,
      geo: { width: geo.width, height: geo.height, items: geo.items.map(({ id: rid, name, path: d, box, lab, tiny }) => ({ id: rid, name, d, box, lab, tiny })) },
      sources: [
        'Borders: Eurostat GISCO, NUTS 2024, 1:20 million (© EuroGeographics for the administrative boundaries)',
        `Figures: Eurostat ${Object.keys(ds).map((k) => DATASETS[level][k].table).join(', ')}`,
      ],
    };
    writeJson(file, out);
    return out;
  }
}

module.exports = { Regions };
