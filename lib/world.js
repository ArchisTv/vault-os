'use strict';
// The world map: country borders (Natural Earth), economy, work, production,
// farming and trade indicators (World Bank), signals of what each country
// lacks or is strong at, and headlines about a country on request.

const path = require('path');
const { fetchJson, fetchText, readJson, writeJson, sleep, ageMs, median } = require('./fetchutil');
const { equalEarth, toSvg } = require('./geo');
const { parseFeed } = require('./news');

const NE_URL = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_50m_admin_0_countries.geojson';
const WB = 'https://api.worldbank.org/v2';
// ILOSTAT: employment by occupation (ISCO-08 major groups), thousands, all countries in one file.
const ILO_URL = 'https://rplumber.ilo.org/data/indicator/?id=EMP_TEMP_SEX_OCU_NB_A&sex=SEX_T&timefrom=2015&type=code&format=.csv';
// Bump when the saved data gains new fields, so it is downloaded again at start.
const DATA_VERSION = 2;

const INDICATORS = [
  { id: 'NY.GDP.PCAP.CD', key: 'gdpPc', group: 'Economy', label: 'Income per person', unit: 'US$ a year', digits: 0 },
  { id: 'NY.GDP.MKTP.KD.ZG', key: 'growth', group: 'Economy', label: 'Economic growth', unit: '% a year', digits: 1 },
  { id: 'SP.POP.TOTL', key: 'pop', group: 'Economy', label: 'Population', unit: 'people', digits: 0 },
  { id: 'SL.AGR.EMPL.ZS', key: 'jobsAgri', group: 'Work', label: 'Jobs in farming', unit: '% of jobs', digits: 0 },
  { id: 'SL.IND.EMPL.ZS', key: 'jobsInd', group: 'Work', label: 'Jobs in industry', unit: '% of jobs', digits: 0 },
  { id: 'SL.SRV.EMPL.ZS', key: 'jobsSrv', group: 'Work', label: 'Jobs in services', unit: '% of jobs', digits: 0 },
  { id: 'SL.UEM.TOTL.ZS', key: 'unemp', group: 'Work', label: 'Unemployment', unit: '% of workforce', digits: 1 },
  { id: 'SE.TER.ENRR', key: 'uni', group: 'Work', label: 'University enrolment', unit: '% of age group', digits: 0 },
  // Professions: share of workers in each ISCO-08 major group (ILOSTAT, not the World Bank).
  { id: 'OCU_ISCO08_1', src: 'ilo', key: 'occMgr', group: 'Professions', label: 'Managers', unit: '% of workers', digits: 0 },
  { id: 'OCU_ISCO08_2', src: 'ilo', key: 'occPro', group: 'Professions', label: 'Professionals (doctors, engineers, teachers…)', unit: '% of workers', digits: 0 },
  { id: 'OCU_ISCO08_3', src: 'ilo', key: 'occTech', group: 'Professions', label: 'Technicians and associate professionals', unit: '% of workers', digits: 0 },
  { id: 'OCU_ISCO08_4', src: 'ilo', key: 'occClerk', group: 'Professions', label: 'Office and clerical workers', unit: '% of workers', digits: 0 },
  { id: 'OCU_ISCO08_5', src: 'ilo', key: 'occSales', group: 'Professions', label: 'Service and sales workers', unit: '% of workers', digits: 0 },
  { id: 'OCU_ISCO08_6', src: 'ilo', key: 'occFarm', group: 'Professions', label: 'Skilled farm, forest and fishery workers', unit: '% of workers', digits: 0 },
  { id: 'OCU_ISCO08_7', src: 'ilo', key: 'occCraft', group: 'Professions', label: 'Craft and trade workers (builders, mechanics…)', unit: '% of workers', digits: 0 },
  { id: 'OCU_ISCO08_8', src: 'ilo', key: 'occOper', group: 'Professions', label: 'Machine operators and drivers', unit: '% of workers', digits: 0 },
  { id: 'OCU_ISCO08_9', src: 'ilo', key: 'occElem', group: 'Professions', label: 'Elementary jobs (cleaners, labourers…)', unit: '% of workers', digits: 0 },
  { id: 'NV.AGR.TOTL.ZS', key: 'vaAgri', group: 'Production', label: 'Farming, forestry and fishing', unit: '% of GDP', digits: 1 },
  { id: 'NV.IND.MANF.ZS', key: 'vaManf', group: 'Production', label: 'Manufacturing', unit: '% of GDP', digits: 1 },
  { id: 'NV.IND.TOTL.ZS', key: 'vaInd', group: 'Production', label: 'Industry and construction', unit: '% of GDP', digits: 1 },
  { id: 'NV.SRV.TOTL.ZS', key: 'vaSrv', group: 'Production', label: 'Services', unit: '% of GDP', digits: 1 },
  { id: 'AG.LND.ARBL.ZS', key: 'arable', group: 'Farming', label: 'Farmland that can be ploughed', unit: '% of land', digits: 0 },
  { id: 'AG.YLD.CREL.KG', key: 'cereal', group: 'Farming', label: 'Grain harvest', unit: 'kg per hectare', digits: 0 },
  { id: 'TM.VAL.FOOD.ZS.UN', key: 'impFood', group: 'Needs', label: 'Food it buys abroad', unit: '% of goods imports', digits: 0 },
  { id: 'TM.VAL.FUEL.ZS.UN', key: 'impFuel', group: 'Needs', label: 'Fuel it buys abroad', unit: '% of goods imports', digits: 0 },
  { id: 'TM.VAL.MANF.ZS.UN', key: 'impManf', group: 'Needs', label: 'Manufactured goods it buys abroad', unit: '% of goods imports', digits: 0 },
  { id: 'TX.VAL.FOOD.ZS.UN', key: 'expFood', group: 'Needs', label: 'Food it sells abroad', unit: '% of goods exports', digits: 0 },
  { id: 'TX.VAL.MANF.ZS.UN', key: 'expManf', group: 'Needs', label: 'Manufactured goods it sells abroad', unit: '% of goods exports', digits: 0 },
  { id: 'IC.BUS.NDNS.ZS', key: 'newBiz', group: 'Business', label: 'New companies', unit: 'per 1,000 adults a year', digits: 1 },
  { id: 'IT.NET.USER.ZS', key: 'internet', group: 'Business', label: 'People online', unit: '% of people', digits: 0 },
];

// Names in headlines that point at a country but aren't its map name.
const ALIASES = {
  USA: ['US', 'U.S.', 'USA', 'America', 'American', 'Americans', 'Washington', 'White House', 'Pentagon'],
  GBR: ['UK', 'U.K.', 'Britain', 'British', 'England', 'English', 'Scotland', 'Scottish', 'Wales', 'Welsh', 'London', 'Downing Street'],
  RUS: ['Russia', 'Russian', 'Russians', 'Moscow', 'Kremlin', 'Putin'],
  UKR: ['Ukraine', 'Ukrainian', 'Ukrainians', 'Kyiv', 'Zelensky', 'Zelenskyy'],
  CHN: ['China', 'Chinese', 'Beijing', 'Xi Jinping'],
  TWN: ['Taiwan', 'Taiwanese', 'Taipei'],
  KOR: ['South Korea', 'South Korean', 'Seoul'],
  PRK: ['North Korea', 'North Korean', 'Pyongyang'],
  JPN: ['Japan', 'Japanese', 'Tokyo'],
  IND: ['India', 'Indian', 'New Delhi', 'Delhi', 'Mumbai'],
  PAK: ['Pakistan', 'Pakistani', 'Islamabad'],
  IRN: ['Iran', 'Iranian', 'Tehran'],
  IRQ: ['Iraq', 'Iraqi', 'Baghdad'],
  ISR: ['Israel', 'Israeli', 'Israelis', 'Netanyahu'],
  PSE: ['Gaza', 'Palestinian', 'Palestinians', 'West Bank', 'Palestine', 'Hamas'],
  SYR: ['Syria', 'Syrian', 'Damascus'],
  LBN: ['Lebanon', 'Lebanese', 'Beirut', 'Hezbollah'],
  TUR: ['Turkey', 'Türkiye', 'Turkish', 'Ankara', 'Istanbul', 'Erdogan'],
  SAU: ['Saudi', 'Saudi Arabia', 'Riyadh'],
  ARE: ['UAE', 'Emirati', 'Dubai', 'Abu Dhabi'],
  EGY: ['Egypt', 'Egyptian', 'Cairo'],
  AFG: ['Afghanistan', 'Afghan', 'Kabul', 'Taliban'],
  DEU: ['Germany', 'German', 'Berlin'],
  FRA: ['France', 'French', 'Paris', 'Macron'],
  ITA: ['Italy', 'Italian', 'Rome'],
  ESP: ['Spain', 'Spanish', 'Madrid'],
  POL: ['Poland', 'Polish', 'Warsaw'],
  NLD: ['Netherlands', 'Dutch', 'Amsterdam'],
  BEL: ['Belgium', 'Belgian'],
  CHE: ['Switzerland', 'Swiss'],
  SWE: ['Sweden', 'Swedish', 'Stockholm'],
  NOR: ['Norway', 'Norwegian', 'Oslo'],
  DNK: ['Denmark', 'Danish', 'Copenhagen'],
  FIN: ['Finland', 'Finnish', 'Helsinki'],
  EST: ['Estonia', 'Estonian', 'Tallinn'],
  LVA: ['Latvia', 'Latvian', 'Riga', 'Rīga', 'Latvija', 'Latvijā', 'Latvijas'],
  LTU: ['Lithuania', 'Lithuanian', 'Vilnius'],
  BLR: ['Belarus', 'Belarusian', 'Minsk', 'Lukashenko'],
  GRC: ['Greece', 'Greek', 'Athens'],
  HUN: ['Hungary', 'Hungarian', 'Budapest', 'Orbán', 'Orban'],
  ROU: ['Romania', 'Romanian', 'Bucharest'],
  BGR: ['Bulgaria', 'Bulgarian', 'Sofia'],
  SRB: ['Serbia', 'Serbian', 'Belgrade'],
  CZE: ['Czech', 'Czechia', 'Prague'],
  AUT: ['Austria', 'Austrian', 'Vienna'],
  IRL: ['Ireland', 'Irish', 'Dublin'],
  PRT: ['Portugal', 'Portuguese', 'Lisbon'],
  CAN: ['Canada', 'Canadian', 'Ottawa'],
  MEX: ['Mexico', 'Mexican'],
  BRA: ['Brazil', 'Brazilian', 'Brasília', 'Brasilia'],
  ARG: ['Argentina', 'Argentine', 'Argentinian', 'Buenos Aires', 'Milei'],
  COL: ['Colombia', 'Colombian', 'Bogotá', 'Bogota'],
  VEN: ['Venezuela', 'Venezuelan', 'Caracas', 'Maduro'],
  CHL: ['Chile', 'Chilean', 'Santiago'],
  PER: ['Peru', 'Peruvian', 'Lima'],
  CUB: ['Cuba', 'Cuban', 'Havana'],
  AUS: ['Australia', 'Australian', 'Canberra', 'Sydney', 'Melbourne'],
  NZL: ['New Zealand', 'Wellington'],
  IDN: ['Indonesia', 'Indonesian', 'Jakarta'],
  PHL: ['Philippines', 'Philippine', 'Filipino', 'Manila'],
  VNM: ['Vietnam', 'Vietnamese', 'Hanoi'],
  THA: ['Thailand', 'Thai', 'Bangkok'],
  MYS: ['Malaysia', 'Malaysian', 'Kuala Lumpur'],
  SGP: ['Singapore', 'Singaporean'],
  MMR: ['Myanmar', 'Burma', 'Burmese'],
  BGD: ['Bangladesh', 'Bangladeshi', 'Dhaka'],
  LKA: ['Sri Lanka', 'Sri Lankan'],
  NPL: ['Nepal', 'Nepalese', 'Kathmandu'],
  ZAF: ['South Africa', 'South African', 'Johannesburg', 'Pretoria', 'Cape Town'],
  NGA: ['Nigeria', 'Nigerian', 'Lagos', 'Abuja'],
  KEN: ['Kenya', 'Kenyan', 'Nairobi'],
  ETH: ['Ethiopia', 'Ethiopian', 'Addis Ababa'],
  SDN: ['Sudan', 'Sudanese', 'Khartoum'],
  SSD: ['South Sudan'],
  COD: ['Congo', 'Congolese', 'DRC', 'Kinshasa'],
  SOM: ['Somalia', 'Somali', 'Mogadishu'],
  MAR: ['Morocco', 'Moroccan', 'Rabat'],
  DZA: ['Algeria', 'Algerian', 'Algiers'],
  TUN: ['Tunisia', 'Tunisian'],
  LBY: ['Libya', 'Libyan', 'Tripoli'],
  YEM: ['Yemen', 'Yemeni', 'Houthi', 'Houthis'],
  QAT: ['Qatar', 'Qatari', 'Doha'],
  KWT: ['Kuwait', 'Kuwaiti'],
  JOR: ['Jordan', 'Jordanian', 'Amman'],
  GEO: ['Georgia', 'Georgian', 'Tbilisi'],
  ARM: ['Armenia', 'Armenian', 'Yerevan'],
  AZE: ['Azerbaijan', 'Azerbaijani', 'Baku'],
  KAZ: ['Kazakhstan', 'Kazakh', 'Astana'],
  MDA: ['Moldova', 'Moldovan', 'Chisinau'],
  HTI: ['Haiti', 'Haitian'],
};

const asNumber = (x) => (x == null || x === '' ? null : Number(x));

// A CSV line to fields: commas inside double quotes stay, "" is a quote.
function csvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') quoted = false; else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out;
}

// ILOSTAT's occupation file → { ISO3: { year, values: { key: { v: share %, year } } } }.
// Per country: the latest year with a total and most major groups; when one
// year has several sources (surveys), the one with the most groups, then the largest total.
function parseOccupations(csv) {
  const occ = INDICATORS.filter((i) => i.src === 'ilo');
  const lines = csv.trim().split(/\r?\n/);
  const head = csvLine(lines[0]);
  const at = (name) => head.indexOf(name);
  const ix = { area: at('ref_area'), source: at('source'), cls: at('classif1'), time: at('time'), v: at('obs_value') };
  if (Object.values(ix).some((n) => n < 0)) throw new Error('ILOSTAT file has unexpected columns');
  const sets = new Map(); // "ISO3|year|source" → { area, year, total, groups: {code: v} }
  for (const line of lines.slice(1)) {
    const f = csvLine(line);
    const cls = f[ix.cls];
    if (!cls.startsWith('OCU_ISCO08_')) continue;
    const v = asNumber(f[ix.v]);
    if (v == null || !Number.isFinite(v)) continue;
    const k = `${f[ix.area]}|${f[ix.time]}|${f[ix.source]}`;
    if (!sets.has(k)) sets.set(k, { area: f[ix.area], year: Number(f[ix.time]), total: null, groups: {} });
    const s = sets.get(k);
    if (cls === 'OCU_ISCO08_TOTAL') s.total = v; else s.groups[cls] = v;
  }
  const best = {};
  for (const s of sets.values()) {
    const n = occ.filter((i) => s.groups[i.id] != null).length;
    if (!s.total || n < 7) continue;
    const b = best[s.area];
    const better = !b || s.year > b.year || (s.year === b.year && (n > b.n || (n === b.n && s.total > b.total)));
    if (better) best[s.area] = { ...s, n };
  }
  const out = {};
  for (const [area, s] of Object.entries(best)) {
    const values = {};
    for (const i of occ) if (s.groups[i.id] != null) values[i.key] = { v: (s.groups[i.id] / s.total) * 100, year: s.year };
    out[area] = { year: s.year, values };
  }
  return out;
}

function signals(values, med) {
  const v = (k) => (values[k] ? values[k].v : null);
  const out = [];
  const add = (kind, key, text) => out.push({ kind, key, text, year: values[key] && values[key].year });
  const pct = (x) => `${Math.round(x)}%`;
  const one = (x) => x.toFixed(1);
  if (v('impFood') >= 15) add('needs', 'impFood', `Buys a lot of its food abroad: ${pct(v('impFood'))} of the goods it imports are food.`);
  if (v('impFuel') >= 20) add('needs', 'impFuel', `Fuel is a big import: ${pct(v('impFuel'))} of goods imports.`);
  if (v('impManf') >= 75) add('needs', 'impManf', `Most of what it imports is manufactured goods: ${pct(v('impManf'))}.`);
  if (v('vaManf') != null && med.vaManf && v('vaManf') < 0.6 * med.vaManf) add('lacks', 'vaManf', `Little manufacturing: ${one(v('vaManf'))}% of GDP, where ${one(med.vaManf)}% is typical for countries with similar income.`);
  if (v('internet') != null && v('internet') < 50) add('lacks', 'internet', `Only ${pct(v('internet'))} of people use the internet.`);
  if (v('growth') != null && v('growth') < 0) add('lacks', 'growth', `The economy shrank by ${one(Math.abs(v('growth')))}% in the latest year.`);
  if (v('unemp') >= 10) add('people', 'unemp', `High unemployment: ${one(v('unemp'))}% of the workforce is looking for work.`);
  if (v('unemp') != null && v('unemp') <= 4) add('people', 'unemp', `Low unemployment (${one(v('unemp'))}%): finding staff can be hard.`);
  if (v('jobsAgri') >= 30) add('people', 'jobsAgri', `Many people work in farming: ${pct(v('jobsAgri'))} of jobs.`);
  if (v('uni') >= 75) add('people', 'uni', `Many young people go to university: ${pct(v('uni'))} of the age group.`);
  if (v('expFood') >= 30) add('strong', 'expFood', `Sells a lot of food abroad: ${pct(v('expFood'))} of goods exports.`);
  if (v('expManf') >= 60) add('strong', 'expManf', `Sells mostly manufactured goods abroad: ${pct(v('expManf'))} of goods exports.`);
  if (v('vaAgri') != null && med.vaAgri && v('vaAgri') >= 2 * med.vaAgri && v('vaAgri') >= 5) add('strong', 'vaAgri', `Farming is a large part of the economy: ${one(v('vaAgri'))}% of GDP.`);
  if (v('arable') >= 30) add('strong', 'arable', `Much of the land is farmland: ${pct(v('arable'))}.`);
  if (v('internet') >= 90) add('strong', 'internet', `Almost everyone is online: ${pct(v('internet'))} of people.`);
  if (v('newBiz') >= 8) add('strong', 'newBiz', `Many new companies start: ${one(v('newBiz'))} per 1,000 adults a year.`);
  if (v('growth') >= 5) add('strong', 'growth', `Fast-growing economy: ${one(v('growth'))}% in the latest year.`);
  // Professions, against countries with similar income (ILOSTAT).
  const typical = (k) => (med[k] ? ` where ${pct(med[k])} is typical for countries with similar income` : '');
  if (v('occPro') != null && med.occPro && v('occPro') < 0.6 * med.occPro) add('lacks', 'occPro', `Few professionals (doctors, engineers, teachers): ${pct(v('occPro'))} of workers,${typical('occPro')}.`);
  if (v('occCraft') != null && med.occCraft && v('occCraft') < 0.6 * med.occCraft) add('lacks', 'occCraft', `Few craft and trade workers (builders, mechanics, electricians): ${pct(v('occCraft'))} of workers,${typical('occCraft')}.`);
  if (v('occTech') != null && med.occTech && v('occTech') < 0.6 * med.occTech) add('lacks', 'occTech', `Few technicians: ${pct(v('occTech'))} of workers,${typical('occTech')}.`);
  if (v('occPro') != null && med.occPro && v('occPro') >= 1.4 * med.occPro) add('strong', 'occPro', `Many professionals: ${pct(v('occPro'))} of workers,${typical('occPro')}.`);
  if (v('occCraft') != null && med.occCraft && v('occCraft') >= 1.4 * med.occCraft) add('strong', 'occCraft', `Many craft and trade workers: ${pct(v('occCraft'))} of workers,${typical('occCraft')} — skills for making and fixing things.`);
  if (v('occOper') != null && med.occOper && v('occOper') >= 1.4 * med.occOper) add('strong', 'occOper', `Many machine operators and drivers: ${pct(v('occOper'))} of workers,${typical('occOper')}.`);
  if (v('occElem') >= 25) add('people', 'occElem', `A quarter or more of workers do elementary jobs (cleaning, labouring): ${pct(v('occElem'))}.`);
  if (v('occFarm') >= 25) add('people', 'occFarm', `Many skilled farm, forest and fishery workers: ${pct(v('occFarm'))} of workers.`);
  return out;
}

class World {
  constructor({ dataDir, log }) {
    this.log = log;
    this.geoFile = path.join(dataDir, 'world-geo.json');
    this.dataFile = path.join(dataDir, 'world.json');
    this.geo = readJson(this.geoFile, null);
    this.data = readJson(this.dataFile, null);
    this.newsCache = new Map();
    this.refreshing = false;
    this.error = '';
    this.buildAliases();
  }

  buildAliases() {
    const list = [];
    const add = (alias, id) => { if (alias && alias.length >= 2) list.push({ alias, id }); };
    for (const c of (this.geo && this.geo.items) || []) { add(c.name, c.id); if (c.short !== c.name) add(c.short, c.id); }
    for (const [id, names] of Object.entries(ALIASES)) for (const n of names) add(n, id);
    // Longest first, so "South Sudan" wins over "Sudan" and "Papua New Guinea" over "Guinea".
    list.sort((a, b) => b.alias.length - a.alias.length);
    this.aliases = list.map(({ alias, id }) => {
      const esc = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const caseSensitive = alias.length <= 4 && alias === alias.toUpperCase();
      return { id, re: new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, caseSensitive ? 'gu' : 'giu') };
    });
    // Answers of countriesIn by text: the 540 names over 600 headlines take almost a
    // second, and after a news refresh nearly every headline is one already seen.
    this.inCache = new Map();
  }

  // Which countries a headline talks about, without counting overlapping names twice.
  countriesIn(text) {
    const key = String(text);
    const hit = this.inCache.get(key);
    if (hit) return hit.slice();
    const out = this.countriesInNow(key);
    this.inCache.set(key, out);
    if (this.inCache.size > 5000) this.inCache.delete(this.inCache.keys().next().value);
    return out.slice();
  }

  countriesInNow(text) {
    const taken = [];
    const found = new Set();
    for (const { id, re } of this.aliases) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text))) {
        const a = m.index;
        const b = a + m[0].length;
        if (taken.some(([x, y]) => a < y && b > x)) continue;
        taken.push([a, b]);
        found.add(id);
      }
    }
    return [...found];
  }

  async ensureGeo() {
    if (this.geo) return;
    this.log('world: downloading country borders (Natural Earth, 1:50m)');
    const gj = JSON.parse(await fetchText(NE_URL, { timeoutMs: 120000 }));
    // Natural Earth keeps a few retired World Bank codes; these are the current ones.
    const FIX = { ROM: 'ROU', TMP: 'TLS', ZAR: 'COD', ADO: 'AND', KSV: 'XKX', WBG: 'PSE', IMY: 'IMN' };
    const pick = (p) => {
      const code = [p.ISO_A3_EH, p.WB_A3, p.ADM0_A3].find((x) => x && x !== '-99');
      return FIX[code] || code;
    };
    const features = gj.features
      .filter((f) => f.properties.ADM0_A3 !== 'ATA')
      .map((f) => ({
        id: pick(f.properties),
        iso2: f.properties.ISO_A2_EH !== '-99' ? f.properties.ISO_A2_EH : null,
        name: f.properties.NAME_LONG || f.properties.NAME,
        short: f.properties.NAME,
        continent: f.properties.CONTINENT,
        subregion: f.properties.SUBREGION,
        geometry: f.geometry,
      }));
    this.geo = { source: 'Natural Earth 1:50m admin-0 countries (public domain)', ...toSvg(features, { project: equalEarth, width: 1000, tol: 0.35, minArea: 0.4 }) };
    writeJson(this.geoFile, this.geo);
    this.buildAliases();
  }

  async refresh({ force = false } = {}) {
    if (this.refreshing) return;
    if (!force && this.data && this.data.version === DATA_VERSION && ageMs(this.dataFile) < 7 * 864e5) return;
    this.refreshing = true;
    this.error = '';
    try {
      await this.ensureGeo();
      const meta = await fetchJson(`${WB}/country?format=json&per_page=400`);
      const countries = {};
      for (const c of meta[1] || []) {
        if (!c.region || c.region.value === 'Aggregates') continue;
        countries[c.id] = { name: c.name, iso2: c.iso2Code, region: c.region.value, income: c.incomeLevel && c.incomeLevel.value, capital: c.capitalCity, values: {} };
      }
      const failed = [];
      for (const ind of INDICATORS.filter((i) => !i.src)) {
        try {
          const url = `${WB}/country/all/indicator/${ind.id}?format=json&per_page=400&mrnev=1`;
          const rows = await fetchJson(url, { timeoutMs: 60000 }).catch(async () => { await sleep(3000); return fetchJson(url, { timeoutMs: 60000 }); });
          for (const r of rows[1] || []) {
            const c = countries[r.countryiso3code];
            const v = asNumber(r.value);
            if (c && v != null) c.values[ind.key] = { v, year: Number(r.date) };
          }
        } catch (e) {
          failed.push(`${ind.label} (${e.message})`);
          // Keep the last good values, so one slow answer from the World Bank
          // doesn't empty an indicator until the next run.
          const old = this.data && this.data.countries;
          if (old) for (const [id, c] of Object.entries(countries)) if (old[id] && old[id].values[ind.key]) c.values[ind.key] = old[id].values[ind.key];
        }
        await sleep(150);
      }
      // Professions from ILOSTAT. If the download fails, the shares from the last good download stay.
      try {
        const occ = parseOccupations(await fetchText(ILO_URL, { timeoutMs: 120000 }));
        for (const [id, o] of Object.entries(occ)) if (countries[id]) Object.assign(countries[id].values, o.values);
      } catch (e) {
        failed.push(`Professions (ILOSTAT: ${e.message})`);
        const old = this.data && this.data.countries;
        const keys = INDICATORS.filter((i) => i.src === 'ilo').map((i) => i.key);
        if (old) for (const [id, c] of Object.entries(countries)) for (const k of keys) if (old[id] && old[id].values[k]) c.values[k] = old[id].values[k];
      }
      // Typical values per income group, so "small" and "large" mean small for that kind of country.
      const groups = {};
      for (const c of Object.values(countries)) (groups[c.income] = groups[c.income] || []).push(c);
      const medians = {};
      for (const [g, list] of Object.entries(groups)) {
        medians[g] = {};
        for (const ind of INDICATORS) medians[g][ind.key] = median(list.map((c) => c.values[ind.key] && c.values[ind.key].v));
      }
      for (const c of Object.values(countries)) c.signals = signals(c.values, medians[c.income] || {});
      this.data = {
        version: DATA_VERSION,
        updatedAt: Date.now(),
        source: 'World Bank World Development Indicators (api.worldbank.org); professions: ILOSTAT employment by occupation, ISCO-08 (ilostat.ilo.org)',
        countries,
        medians,
        failed,
      };
      writeJson(this.dataFile, this.data);
      if (failed.length) this.log(`world: ${failed.length} indicator(s) failed: ${failed.join('; ')}`);
    } catch (e) {
      this.error = e.message;
      this.log(`world refresh failed: ${e.message}`);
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
      updatedAt: this.data && this.data.updatedAt,
      sources: [this.geo && this.geo.source, this.data && this.data.source].filter(Boolean),
      indicators: INDICATORS.map(({ id, ...rest }) => ({ code: id, ...rest })),
      // Typical values for each income group, for "typical for countries with similar income".
      medians: this.data ? this.data.medians : {},
      geo: this.geo ? { width: this.geo.width, height: this.geo.height, items: this.geo.items.map(({ id, name, path: d, box, lab, tiny, continent }) => ({ id, name, d, box, lab, tiny, continent })) } : null,
      countries: this.data ? this.data.countries : {},
    };
  }

  name(id) {
    const g = this.geo && this.geo.items.find((c) => c.id === id);
    const d = this.data && this.data.countries[id];
    return (g && g.name) || (d && d.name) || id;
  }

  // Headlines about one country, from Google News in English, kept for 30 minutes.
  async countryNews(id) {
    const hit = this.newsCache.get(id);
    if (hit && Date.now() - hit.at < 30 * 60e3) return hit;
    const name = this.name(id);
    const q = encodeURIComponent(`"${name}" when:2d`);
    const feed = { id: `country-${id}`, name: 'Google News', section: 'country' };
    const xml = await fetchText(`https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`, { timeoutMs: 15000 });
    const items = parseFeed(xml, feed).sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 25);
    const entry = { at: Date.now(), name, items };
    this.newsCache.set(id, entry);
    return entry;
  }
}

module.exports = { World, INDICATORS, parseOccupations, signals };
