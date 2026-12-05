'use strict';
// The Latvia map: 43 local governments (7 state cities, 36 municipalities)
// with population, households, wages, jobs, businesses by activity, what is
// missing compared with a typical municipality, and room for a new business.
// Borders: geoBoundaries (Geoportal of Latvia). Numbers: data.stat.gov.lv.

const path = require('path');
const { fetchJson, fetchText, readJson, writeJson, sleep, ageMs, median } = require('./fetchutil');
const { localProjection, toSvg } = require('./geo');

const PX = 'https://data.stat.gov.lv/api/v1/en/OSP_PUB/START';
const GB_API = 'https://www.geoboundaries.org/api/current/gbOpen/LVA/ADM1/';

const REGIONS = [
  { code: 'LV00A', name: 'Rīga region', members: ['Rīga', 'Jūrmalas', 'Ādažu novads', 'Ķekavas novads', 'Mārupes novads', 'Olaines novads', 'Ropažu novads', 'Salaspils novads', 'Siguldas novads'] },
  { code: 'LV00B', name: 'Kurzeme', members: ['Liepājas', 'Ventspils', 'Dienvidkurzemes novads', 'Kuldīgas novads', 'Saldus novads', 'Talsu novads', 'Ventspils novads', 'Tukuma novads'] },
  { code: 'LV00C', name: 'Vidzeme', members: ['Alūksnes novads', 'Cēsu novads', 'Gulbenes novads', 'Madonas novads', 'Smiltenes novads', 'Valkas novads', 'Valmieras novads', 'Limbažu novads', 'Ogres novads', 'Saulkrastu novads'] },
  { code: 'LV009', name: 'Zemgale', members: ['Jelgavas', 'Aizkraukles novads', 'Bauskas novads', 'Dobeles novads', 'Jelgavas novads', 'Jēkabpils novads'] },
  { code: 'LV005', name: 'Latgale', members: ['Daugavpils', 'Rēzeknes', 'Augšdaugavas novads', 'Balvu novads', 'Krāslavas novads', 'Līvānu novads', 'Ludzas novads', 'Preiļu novads', 'Rēzeknes novads'] },
];
const REGION_SOURCE = 'Statistical regions: Cabinet of Ministers order No. 911, version in force from 27.10.2024 (likumi.lv/ta/id/328252)';

// The borders file predates this merger. Evidence: CSP gives Madona a new code from
// 01.07.2025, and its 2025 population equals the old Madona plus Varakļāni (29,922 = 27,102 + 2,820).
const MERGED = { 'Varakļānu novads': { into: 'Madonas novads', since: '2025-07-01' } };
const NOT_FOR_CITIES = new Set(['A', 'A01', 'A02', 'A03', 'B']);
const CITY_NAMES = { Rīga: 'Rīga', Jūrmalas: 'Jūrmala', Liepājas: 'Liepāja', Ventspils: 'Ventspils', Jelgavas: 'Jelgava', Rēzeknes: 'Rēzekne', Daugavpils: 'Daugavpils' };

const SECTIONS = {
  A: 'Farming, forestry, fishing', B: 'Mining', C: 'Manufacturing', D: 'Energy', E: 'Water and waste',
  F: 'Construction', G: 'Trade and car repair', H: 'Transport and storage', I: 'Hotels and food service',
  J: 'Information and communication', K: 'Finance and insurance', L: 'Real estate', M: 'Professional and technical',
  N: 'Administrative and support', O: 'Public administration', P: 'Education', Q: 'Health and social care',
  R: 'Arts and recreation', S: 'Other services', T: 'Households as employers', U: 'International bodies',
};

// Activities a small business might start, by NACE code.
const ACTIVITIES = [
  { code: 'N81', label: 'Cleaning and building services' },
  { code: 'S96', label: 'Personal services (laundry, hair, beauty)' },
  { code: 'G45', label: 'Car sales and repair' },
  { code: 'C18', label: 'Printing' },
  { code: 'C17', label: 'Paper and packaging products' },
  { code: 'G47', label: 'Shops' },
  { code: 'G46', label: 'Wholesale' },
  { code: 'I56', label: 'Cafés and restaurants' },
  { code: 'I55', label: 'Accommodation' },
  { code: 'F', label: 'Construction' },
  { code: 'A01', label: 'Farming' },
  { code: 'A02', label: 'Forestry' },
  { code: 'C10', label: 'Food production' },
  { code: 'C16', label: 'Wood products' },
  { code: 'C31', label: 'Furniture making' },
  { code: 'H49', label: 'Road transport' },
  { code: 'J62', label: 'Software and IT services' },
  { code: 'M', label: 'Professional services' },
  { code: 'Q86', label: 'Health care' },
  { code: 'P', label: 'Education' },
  { code: 'R93', label: 'Sports and recreation' },
];

const TABLES = {
  pop: { path: 'POP/IR/IRS/IRS031', title: 'Population at the beginning of the year' },
  hh: { path: 'POP/MV/MVS/MVS011', title: 'Private households and their average size' },
  ent: { path: 'ENT/UZ/UZS/UZS031', title: 'Economically active market-sector enterprises by activity' },
  work: { path: 'EMP/NB/NBLA/EKA071', title: 'Residents aged 15+ by the activity they work in' },
  rates: { path: 'EMP/NBB/NBA/EKA140', title: 'Employment and unemployment rates' },
  wage: { path: 'EMP/DS/DSV/RIG110', title: 'Average and median gross monthly wages' },
};

const fold = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const lcp = (a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; };

function jsonStat(ds) {
  const ids = ds.id;
  const size = ds.size;
  const index = ids.map((id) => {
    const idx = ds.dimension[id].category.index;
    return Array.isArray(idx) ? Object.fromEntries(idx.map((k, i) => [k, i])) : idx;
  });
  const keys = (dim) => {
    const d = ids.indexOf(dim);
    return d < 0 ? [] : Object.keys(index[d]).sort((a, b) => index[d][a] - index[d][b]);
  };
  const get = (coord) => {
    let pos = 0;
    for (let d = 0; d < ids.length; d++) {
      let i = coord[ids[d]] === undefined ? (size[d] === 1 ? 0 : undefined) : index[d][coord[ids[d]]];
      if (i === undefined) return null;
      pos = pos * size[d] + i;
    }
    const v = ds.value[pos];
    return v == null ? null : Number(v);
  };
  return { get, keys, updated: ds.updated };
}

async function pxMeta(table) {
  return fetchJson(`${PX}/${table}`, { timeoutMs: 30000 });
}

async function pxData(table, query) {
  const body = JSON.stringify({ query, response: { format: 'json-stat2' } });
  return jsonStat(await fetchJson(`${PX}/${table}`, { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, timeoutMs: 60000 }));
}

const item = (code, values) => ({ code, selection: { filter: 'item', values } });
const latest = (n = 1) => ({ code: 'TIME', selection: { filter: 'top', values: [String(n)] } });

class Latvia {
  constructor({ dataDir, log }) {
    this.log = log;
    this.geoFile = path.join(dataDir, 'latvia-geo.json');
    this.dataFile = path.join(dataDir, 'latvia.json');
    this.geo = readJson(this.geoFile, null);
    this.data = readJson(this.dataFile, null);
    this.refreshing = false;
    this.error = '';
  }

  async ensureGeo() {
    if (this.geo) return;
    this.log('latvia: downloading municipality borders (geoBoundaries ADM1)');
    const api = await fetchJson(GB_API);
    const gj = JSON.parse(await fetchText(api.simplifiedGeometryGeoJSON, { timeoutMs: 120000 }));
    const regionOf = (n) => REGIONS.find((r) => r.members.includes(n));
    const features = gj.features.map((f) => {
      const n = f.properties.shapeName;
      const city = !/novads$/i.test(n);
      const r = regionOf(n);
      return { id: n, name: city ? CITY_NAMES[n] || n : n, city, region: r ? r.code : null, geometry: f.geometry };
    });
    this.geo = {
      source: `Borders: geoBoundaries LVA ADM1 (${api.boundarySource}, ${api.boundaryYearRepresented}), ${api.boundaryLicense}`,
      ...toSvg(features, { project: localProjection(56.9), width: 900, tol: 0.6, minArea: 1 }),
    };
    writeJson(this.geoFile, this.geo);
  }

  // Each map unit gets the statistics codes for the same territory, matched by name.
  matchUnits(areaValues, areaTexts) {
    const csp = areaValues.map((code, i) => ({ code, text: areaTexts[i] }))
      .filter((a) => /^LV\d{7}$/.test(a.code))
      .map((a) => ({ ...a, city: !/municipality/i.test(a.text), stem: fold(a.text.replace(/\(.*?\)/g, '').replace(/municipality/i, '')), from: /from/i.test(a.text) }));
    const units = [];
    for (const g of this.geo.items) {
      if (MERGED[g.id]) continue;
      const stem = fold(g.id.replace(/novads$/i, ''));
      const pool = csp.filter((a) => a.city === g.city);
      const best = Math.max(0, ...pool.map((a) => lcp(a.stem, stem)));
      const codes = best >= 3 ? pool.filter((a) => lcp(a.stem, stem) === best).sort((a, b) => b.from - a.from) : [];
      if (!codes.length) this.log(`latvia: no statistics code matched for ${g.id}`);
      units.push({ id: g.id, name: g.name, city: g.city, region: g.region, codes: codes.map((a) => a.code), nameEn: codes[0] ? codes[0].text : '' });
    }
    return units;
  }

  async refresh({ force = false } = {}) {
    if (this.refreshing) return;
    if (!force && this.data && ageMs(this.dataFile) < 7 * 864e5) return;
    this.refreshing = true;
    this.error = '';
    try {
      await this.ensureGeo();
      const metas = {};
      for (const [k, t] of Object.entries(TABLES)) { metas[k] = await pxMeta(t.path); await sleep(300); }
      const dim = (k, code) => metas[k].variables.find((v) => v.code === code);
      const areaDim = (k) => dim(k, 'AREA') || dim(k, 'AllAreaLV');
      const entArea = areaDim('ent');
      const units = this.matchUnits(entArea.values, entArea.valueTexts);
      const wanted = ['LV', ...REGIONS.map((r) => r.code), ...units.flatMap((u) => u.codes)];
      const areasFor = (k) => wanted.filter((c) => areaDim(k).values.includes(c));
      const sources = [];
      const fetchTable = async (k, query) => {
        const ds = await pxData(TABLES[k].path, [...query, item(areaDim(k).code, areasFor(k))]);
        const years = ds.keys('TIME');
        sources.push({ table: TABLES[k].path.split('/').pop(), title: TABLES[k].title, year: years[years.length - 1], updated: ds.updated });
        await sleep(400);
        return { ds, years, area: areaDim(k).code };
      };

      const pop = await fetchTable('pop', [item('INDICATOR', ['POP_SY']), latest(2)]);
      const hh = await fetchTable('hh', [item('ContentsCode', ['MVS011', 'MVS0111']), latest()]);
      const naceAll = dim('ent', 'NACE').values;
      const ent = await fetchTable('ent', [item('NACE', naceAll), item('ENTEMP', ['EMP_TOTAL']), latest()]);
      const workNace = dim('work', 'NACE').values;
      const work = await fetchTable('work', [item('NACE', workNace), item('SEX', ['T']), item('AgeGroup', ['TOTAL']), latest()]);
      const rates = await fetchTable('rates', [item('SEX', ['T']), item('AGE', ['TOTAL']), latest()]);
      const wage = await fetchTable('wage', [item('GRS_NET', ['GRS']), item('INDICATOR', ['AVWAG_M', 'MDWAG_M']), latest()]);

      const last = (t) => t.years[t.years.length - 1];
      const val = (t, codes, coord) => {
        for (const c of codes) {
          const v = t.ds.get({ ...coord, [t.area]: c, TIME: coord.TIME || last(t) });
          if (v != null) return v;
        }
        return null;
      };
      const describe = (codes) => {
        const o = {};
        o.pop = val(pop, codes, { INDICATOR: 'POP_SY' });
        const prev = pop.years.length > 1 ? val(pop, codes, { INDICATOR: 'POP_SY', TIME: pop.years[0] }) : null;
        o.popChange = o.pop != null && prev ? ((o.pop - prev) / prev) * 100 : null;
        const hhK = val(hh, codes, { ContentsCode: 'MVS011' });
        o.households = hhK != null ? Math.round(hhK * 1000) : null;
        o.hhSize = val(hh, codes, { ContentsCode: 'MVS0111' });
        // The household table gives Riga more households than residents; keep only plausible rows.
        if (o.households != null && o.pop && o.households > o.pop / 1.2) { o.households = null; o.hhSize = null; }
        o.ent = {};
        for (const n of naceAll) { const v = val(ent, codes, { NACE: n, ENTEMP: 'EMP_TOTAL' }); if (v != null) o.ent[n] = v; }
        o.entTotal = o.ent.TOTAL != null ? o.ent.TOTAL : null;
        o.entPer1000 = o.entTotal != null && o.pop ? (o.entTotal / o.pop) * 1000 : null;
        o.work = {};
        for (const n of workNace) { const v = val(work, codes, { NACE: n, SEX: 'T', AgeGroup: 'TOTAL' }); if (v != null) o.work[n] = v; }
        o.actRate = val(rates, codes, { SEX: 'T', AGE: 'TOTAL', ContentsCode: 'EKA140' });
        o.empRate = val(rates, codes, { SEX: 'T', AGE: 'TOTAL', ContentsCode: 'EKA1401' });
        o.unempRate = val(rates, codes, { SEX: 'T', AGE: 'TOTAL', ContentsCode: 'EKA1402' });
        o.wage = val(wage, codes, { GRS_NET: 'GRS', INDICATOR: 'AVWAG_M' });
        o.wageMedian = val(wage, codes, { GRS_NET: 'GRS', INDICATOR: 'MDWAG_M' });
        return o;
      };

      const national = describe(['LV']);
      const regions = REGIONS.map((r) => ({ code: r.code, name: r.name, members: r.members, ...describe([r.code]) }));
      for (const u of units) Object.assign(u, describe(u.codes));

      // "Missing" means fewer businesses of a kind per resident than the typical (median) municipality.
      const codes = naceAll.filter((n) => n !== 'TOTAL');
      const typical = {};
      for (const n of codes) typical[n] = median(units.filter((u) => u.pop).map((u) => ((u.ent[n] || 0) / u.pop) * 1000));
      const labelOf = (n) => (SECTIONS[n] ? SECTIONS[n] : ((ACTIVITIES.find((a) => a.code === n) || {}).label || n));
      const readable = codes.filter((n) => SECTIONS[n] || ACTIVITIES.some((a) => a.code === n));
      for (const u of units) {
        u.gaps = [];
        u.strengths = [];
        if (!u.pop) continue;
        for (const n of readable) {
          if (u.city && NOT_FOR_CITIES.has(n)) continue;
          const expected = (typical[n] * u.pop) / 1000;
          const actual = u.ent[n] || 0;
          if (expected >= 3 && actual < 0.6 * expected) u.gaps.push({ code: n, label: labelOf(n), actual, expected: Math.round(expected) });
          if (actual >= 5 && expected > 0 && actual >= 1.6 * expected) u.strengths.push({ code: n, label: labelOf(n), actual, expected: Math.round(expected) });
        }
        u.gaps.sort((a, b) => (b.expected - b.actual) - (a.expected - a.actual));
        u.strengths.sort((a, b) => b.actual / b.expected - a.actual / a.expected);
        u.gaps = u.gaps.slice(0, 8);
        u.strengths = u.strengths.slice(0, 6);
      }

      // Room for a new business: residents per existing business of that kind, against the
      // typical municipality, times the local wage level against Latvia's.
      const activities = ACTIVITIES.filter((a) => naceAll.includes(a.code));
      for (const a of activities) {
        const per = units.filter((u) => u.pop && ((typical[a.code] || 0) * u.pop) / 1000 >= 1).map((u) => u.pop / Math.max(u.ent[a.code] || 0, 0.5));
        const mid = median(per);
        a.typicalPer1000 = typical[a.code];
        for (const u of units) {
          u.room = u.room || {};
          if (!u.pop || !mid || ((typical[a.code] || 0) * u.pop) / 1000 < 1) { u.room[a.code] = null; continue; }
          const perBiz = u.pop / Math.max(u.ent[a.code] || 0, 0.5);
          const wageFactor = u.wage && national.wage ? u.wage / national.wage : 1;
          // Capped at 5: above that the figure mostly says "none here yet", not "five times the room".
          u.room[a.code] = Math.min(5, Math.round((perBiz / mid) * wageFactor * 100) / 100);
        }
      }

      this.data = {
        updatedAt: Date.now(),
        source: 'Official Statistics Portal of Latvia (data.stat.gov.lv)',
        regionSource: REGION_SOURCE,
        tables: sources,
        sections: SECTIONS,
        activities,
        typical,
        national,
        regions,
        units,
      };
      writeJson(this.dataFile, this.data);
    } catch (e) {
      this.error = e.message;
      this.log(`latvia refresh failed: ${e.message}`);
      throw e;
    } finally {
      this.refreshing = false;
    }
  }

  view() {
    return {
      ready: Boolean(this.geo && this.data),
      refreshing: this.refreshing,
      error: this.error,
      geo: this.geo ? {
        width: this.geo.width,
        height: this.geo.height,
        source: this.geo.source,
        items: this.geo.items.map(({ id, name, path: d, box, lab, city, region }) => {
          const m = MERGED[id];
          return { id: m ? m.into : id, name, d, box, lab, city, region: m ? 'LV00C' : region, partOf: m ? m.into : null, since: m ? m.since : null };
        }),
      } : null,
      ...(this.data || {}),
    };
  }

  unit(id) {
    return this.data && this.data.units.find((u) => u.id === id || fold(u.name) === fold(String(id)));
  }
}

module.exports = { Latvia, SECTIONS, ACTIVITIES };
