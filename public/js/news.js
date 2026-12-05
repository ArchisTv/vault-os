// News: live headlines from Latvia and the world, grouped into sections by
// region. Each shows where it came from, its social impact, which business it
// may touch, and the listed companies it names, with their share price and the
// StockTwits community's mood. Guesses are labelled as guesses, Claude's
// ratings say so, and community sentiment is never presented as a forecast.

import { h, fill, timeAgo, safeHref, post, plural } from './util.js';
import { openApp } from './os.js';

const FILTERS = [['all', 'All'], ['mine', 'My businesses'], ['companies', 'Companies'], ['negative', 'Negative'], ['positive', 'Positive'], ['neutral', 'Neutral']];
const IMPACT = { positive: 'Positive', negative: 'Negative', neutral: 'Neutral' };
const PER_GROUP = 30;
const MAX_LIST = 150;
const STORE = 'vaultos.news';

const saved = (() => { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; } })();
const ui = { filter: 'all', source: '', message: '', working: '', section: saved.section || 'all', collapsed: new Set(saved.collapsed || []) };

function remember() {
  try { localStorage.setItem(STORE, JSON.stringify({ section: ui.section, collapsed: [...ui.collapsed] })); } catch { /* private mode */ }
}

const touchesMine = (it) => (it.analysis.method === 'claude' ? (it.analysis.businesses || []).length > 0 : it.relevance.length > 0);

// ---- companies: price and community outlook ---------------------------------------

const money = (n) => n.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: n < 10 ? 3 : 2 });
const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(2)}%`;

function change(n, label) {
  if (n == null) return null;
  const dir = n > 0 ? 'up' : n < 0 ? 'down' : 'flat';
  return h('span', { class: `move move--${dir}`, title: `Change over ${label}` }, `${dir === 'up' ? '▲' : dir === 'down' ? '▼' : '■'} ${signed(n)} ${label}`);
}

function priceText(q) {
  if (!q) return h('span', { class: 'quiet' }, 'Price not checked yet');
  if (q.error) return h('span', { class: 'quiet', title: `Yahoo Finance: ${q.error}` }, 'Price: no data');
  return h('span', { class: 'price', title: `${q.source}${q.exchange ? `, ${q.exchange}` : ''}${q.asOf ? `, last trade ${new Date(q.asOf).toLocaleString()}` : ''}. May be delayed.` },
    h('b', {}, `${money(q.price)} ${q.currency}`), ' ', change(q.dayPct, '1 day'), ' ', change(q.weekPct, '5 days'));
}

function outlookText(s) {
  const label = 'Community outlook: ';
  if (!s) return h('span', { class: 'outlook quiet' }, label, 'not checked yet');
  if (s.none) return h('span', { class: 'outlook quiet', title: 'No StockTwits symbol is set for this company in companies.json' }, label, 'no data (not on StockTwits)');
  if (s.error) return h('span', { class: 'outlook quiet', title: `StockTwits: ${s.error}` }, label, 'no data');
  if (!s.tagged) return h('span', { class: 'outlook quiet' }, label, `no tagged posts among the ${s.messages} newest`);
  const bull = Math.round((s.bullish / s.tagged) * 100);
  const oldest = s.since ? `, oldest ${timeAgo(s.since)}` : '';
  return h('span', {
    class: 'outlook',
    title: `${s.bullish} bullish and ${s.bearish} bearish among ${s.tagged} tagged of the ${s.messages} newest StockTwits posts on ${s.symbol}${oldest}. Authors tag their own posts. This is community sentiment, not a forecast or financial advice.`,
  }, label, h('b', {}, `${bull}% bullish`), ` (${plural(s.tagged, 'message')}${oldest})`, s.tagged < 5 ? ' — too few to mean much' : '');
}

function companyLine(c, markets, note) {
  const m = markets[c.ticker] || {};
  return h('li', { class: 'co' },
    h('span', { class: 'co-name' }, c.name, ' ', h('span', { class: 'co-tick' }, c.ticker), note ? h('span', { class: 'co-note' }, ` · ${note}`) : null),
    priceText(m.quote),
    outlookText(m.sentiment),
    h('button', {
      type: 'button', class: 'btn co-chart', title: `Chart, headlines, key levels and signals for ${c.name}`,
      onclick: () => openApp('markets', { symbol: c.ticker }),
    }, 'Chart'));
}

function companySummary(items, markets) {
  const tally = new Map();
  for (const it of items) for (const c of it.companies) tally.set(c.ticker, { ...c, n: ((tally.get(c.ticker) || {}).n || 0) + 1 });
  const rows = [...tally.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  if (!rows.length) return null;
  return h('details', { class: 'co-sum', open: true },
    h('summary', {}, `${plural(rows.length, 'company', 'companies')} named in these headlines`),
    h('ul', { class: 'cos cos--sum' }, rows.map((c) => companyLine(c, markets, plural(c.n, 'headline')))));
}

// ---- one headline ---------------------------------------------------------------------

function businessChips(it) {
  const a = it.analysis;
  if (a.method === 'claude') {
    return (a.businesses || []).map((b) => h('span', { class: `chip fx-${b.effect}`, title: `${b.effect} for ${b.name}` }, `${b.name}: ${b.effect}`));
  }
  return it.relevance.map((r) => h('span', { class: 'chip', title: `Matched: ${r.words.join(', ')}` }, r.label));
}

function story(it, markets, sectionLabel) {
  const a = it.analysis;
  const href = safeHref(it.link);
  return h('li', { class: 'story', 'data-impact': a.impact },
    h('p', { class: 'story-meta' }, sectionLabel ? `${sectionLabel} · ` : '', it.source, it.via ? ` via ${it.via}` : '', it.at ? ', ' : '', it.at ? h('span', { 'data-at': it.at }, timeAgo(it.at)) : ''),
    href ? h('a', { class: 'story-title', href, target: '_blank', rel: 'noopener noreferrer' }, it.title) : h('span', { class: 'story-title' }, it.title),
    h('div', { class: 'story-tags' },
      h('span', {
        class: 'chip impact',
        'data-v': a.impact,
        title: a.method === 'claude' ? 'Social impact, rated by Claude' : `Social impact, guessed from words${a.words && a.words.length ? `: ${a.words.join(', ')}` : ''}`,
      }, `${IMPACT[a.impact]} impact`),
      h('span', { class: 'chip quiet' }, a.method === 'claude' ? 'rated by Claude' : 'keyword guess'),
      businessChips(it)),
    a.why ? h('p', { class: 'why' }, a.why) : null,
    it.companies.length ? h('ul', { class: 'cos', 'aria-label': 'Companies named' }, it.companies.map((c) => companyLine(c, markets))) : null);
}

// ---- biggest stories now ------------------------------------------------------------

const SCALE = { local: 'Local', national: 'Whole country', global: 'Worldwide' };

function topStory(s, i, label) {
  const href = safeHref(s.link);
  const names = s.sources.map((x) => x.replace(/^https?:\/\//, '').replace(/\/$/, ''));
  return h('li', { class: 'top-story', 'data-impact': s.impact },
    h('span', { class: 'top-n', 'aria-hidden': 'true' }, String(i + 1)),
    h('div', { class: 'top-body' },
      href ? h('a', { class: 'story-title', href, target: '_blank', rel: 'noopener noreferrer' }, s.title) : h('span', { class: 'story-title' }, s.title),
      h('p', { class: 'story-meta' },
        h('b', {}, plural(s.n, 'source')), `: ${names.join(', ')}${s.n > names.length ? ` and ${s.n - names.length} more` : ''} · `,
        h('span', { 'data-at': s.at }, timeAgo(s.at)),
        s.sections.length ? ` · ${s.sections.map((x) => label[x] || x).join(', ')}` : ''),
      h('div', { class: 'story-tags' },
        h('span', { class: 'chip impact', 'data-v': s.impact, title: s.method === 'claude' ? 'Social impact, rated by Claude' : 'Social impact, guessed from words' }, `${IMPACT[s.impact]} impact`),
        s.scale ? h('span', { class: 'chip', title: 'How far the impact reaches, rated by Claude' }, SCALE[s.scale]) : null,
        h('span', { class: 'chip quiet' }, s.method === 'claude' ? 'rated by Claude' : 'not rated yet')),
      s.public ? h('p', { class: 'why' }, h('b', {}, 'Who it affects: '), s.public) : null,
      s.why ? h('p', { class: 'why' }, s.why) : null));
}

function topBlock(list, title, label) {
  if (!list || !list.length) return null;
  return h('section', { class: 'top-news', 'aria-label': title },
    h('h3', {}, title, h('span', { class: 'quiet' }, ' — the stories most sources are telling, last 36 hours')),
    h('ol', { class: 'top-list' }, list.map((s, i) => topStory(s, i, label))));
}

// ---- actions -------------------------------------------------------------------------

async function act(kind, reload) {
  ui.working = kind;
  ui.message = kind === 'rate' ? 'Claude is reading the headlines…' : 'Collecting headlines…';
  reload(true);
  try {
    if (kind === 'rate') {
      const out = await post('/api/news/analyze');
      ui.message = out.analyzed ? `Claude rated ${plural(out.analyzed, 'headline')}.` : 'Every headline is already rated.';
    } else {
      await post('/api/news/refresh');
      ui.message = '';
    }
  } catch (e) {
    ui.message = e.message;
  } finally {
    ui.working = '';
    reload();
  }
}

// ---- the window ----------------------------------------------------------------------

export function renderNews(body, data, reload) {
  if (!data) { body.replaceChildren(h('p', { class: 'empty' }, 'Collecting headlines…')); return; }
  const { items, meta } = data;
  const markets = data.markets || {};
  const sections = data.sections || [];
  const label = Object.fromEntries(sections.map((s) => [s.id, s.label]));
  if (ui.section !== 'all' && !label[ui.section]) ui.section = 'all';

  const inSection = ui.section === 'all' ? items : items.filter((it) => it.section === ui.section);
  const sources = [...new Set(inSection.map((i) => i.source))].sort((a, b) => a.localeCompare(b));
  if (ui.source && !sources.includes(ui.source)) ui.source = '';
  const base = inSection.filter((it) => (!ui.source || it.source === ui.source)
    && (ui.filter !== 'mine' || touchesMine(it))
    && (ui.filter !== 'companies' || it.companies.length));
  const shown = ['positive', 'negative', 'neutral'].includes(ui.filter) ? base.filter((it) => it.analysis.impact === ui.filter) : base;
  const count = { positive: 0, neutral: 0, negative: 0 };
  for (const it of base) count[it.analysis.impact]++;
  const perSection = {};
  for (const it of items) perSection[it.section] = (perSection[it.section] || 0) + 1;
  const rated = items.filter((it) => it.analysis.method === 'claude').length;
  const busy = Boolean(ui.working || meta.analyzing);
  const mk = meta.markets || {};
  const named = shown.some((it) => it.companies.length);
  const scroll = body.scrollTop;
  const setSection = (id) => { ui.section = id; remember(); reload(true); body.scrollTop = 0; };

  let list;
  if (!shown.length) {
    list = h('p', { class: 'empty' }, items.length ? 'No headlines match this filter.' : 'No headlines yet. Check the internet connection, then press Refresh.');
  } else if (ui.section === 'all') {
    // Every section as its own group; each can be folded away, and stays folded.
    list = sections.map((s) => {
      const group = shown.filter((it) => it.section === s.id);
      if (!group.length) return null;
      const neg = group.filter((it) => it.analysis.impact === 'negative').length;
      return h('details', {
        class: 'news-sec',
        open: !ui.collapsed.has(s.id),
        ontoggle: (e) => { if (e.target.open) ui.collapsed.delete(s.id); else ui.collapsed.add(s.id); remember(); },
      },
      h('summary', {}, h('span', { class: 'sec-name' }, s.label), h('span', { class: 'sec-count' }, `${plural(group.length, 'headline')}${neg ? `, ${neg} negative` : ''}`)),
      h('ul', { class: 'stories' }, group.slice(0, PER_GROUP).map((it) => story(it, markets))),
      group.length > PER_GROUP ? h('button', { type: 'button', class: 'btn more', onclick: () => setSection(s.id) }, `Show all ${group.length} in ${s.label}`) : null);
    });
  } else {
    list = [h('ul', { class: 'stories' }, shown.slice(0, MAX_LIST).map((it) => story(it, markets))),
      shown.length > MAX_LIST ? h('p', { class: 'quiet narrow' }, `Showing the newest ${MAX_LIST} of ${shown.length}.`) : null];
  }

  fill(body,
    h('nav', { class: 'sec-tabs', 'aria-label': 'News sections' },
      [['all', 'All regions', items.length], ...sections.map((s) => [s.id, s.label, perSection[s.id] || 0])].map(([id, text, n]) => h('button', {
        type: 'button', 'aria-pressed': String(ui.section === id), onclick: () => setSection(id),
      }, text, h('span', { class: 'n' }, String(n))))),
    h('div', { class: 'news-tools' },
      h('div', { class: 'seg', role: 'group', 'aria-label': 'Show' }, FILTERS.map(([id, text]) => h('button', {
        type: 'button', 'aria-pressed': String(ui.filter === id), onclick: () => { ui.filter = id; reload(true); },
      }, text))),
      h('select', { 'aria-label': 'Source', onchange: (e) => { ui.source = e.target.value; reload(true); } },
        h('option', { value: '' }, 'All sources'),
        sources.map((src) => h('option', { value: src, selected: src === ui.source }, src))),
      ui.section === 'all' ? h('button', {
        type: 'button', class: 'btn',
        onclick: () => { if (ui.collapsed.size) ui.collapsed.clear(); else sections.forEach((s) => ui.collapsed.add(s.id)); remember(); reload(true); },
      }, ui.collapsed.size ? 'Expand all' : 'Collapse all') : null,
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn', disabled: busy || meta.refreshing, onclick: () => act('refresh', reload) }, meta.refreshing ? 'Collecting…' : 'Refresh'),
      h('button', { type: 'button', class: 'btn btn--primary', disabled: busy, title: `Rates up to 40 new headlines in one request (${meta.model})`, onclick: () => act('rate', reload) },
        ui.working === 'rate' || meta.analyzing ? 'Rating…' : 'Rate with Claude')),
    h('p', { class: 'news-meta' },
      `${plural(items.length, 'headline')} in ${plural(sections.length, 'section')}, updated `, meta.updatedAt ? h('span', { 'data-at': meta.updatedAt }, timeAgo(meta.updatedAt)) : 'never', '. ',
      `${rated} rated by Claude, the rest by keyword guess. `,
      mk.enabled === false ? 'Company prices are switched off. ' : mk.updating ? 'Looking up company prices… ' : mk.updatedAt ? ['Company prices checked ', h('span', { 'data-at': mk.updatedAt }, timeAgo(mk.updatedAt)), '. '] : 'Company prices not checked yet. ',
      ui.message ? h('strong', {}, ui.message) : null,
      meta.allFailed ? h('span', { class: 'err' }, ' Every feed failed at the last try (', h('span', { 'data-at': meta.triedAt }, timeAgo(meta.triedAt)), `): ${plural(meta.errors.length, 'feed')} could not be read, so the headlines shown are from the last successful update. Is the computer offline?`)
      : meta.errors && meta.errors.length ? h('span', { class: 'err' }, ` Could not read:${meta.errors.map((e) => `${e.feed} (${e.error})`).join(', ')}; ${meta.errors.length === 1 ? 'its' : 'their'} earlier headlines stay.`) : null),
    h('div', { class: 'balance', role: 'img', 'aria-label': `${count.positive} positive, ${count.neutral} neutral, ${count.negative} negative` },
      h('span', { class: 'b-pos', style: `flex:${count.positive}` }),
      h('span', { class: 'b-neu', style: `flex:${count.neutral}` }),
      h('span', { class: 'b-neg', style: `flex:${count.negative}` })),
    h('p', { class: 'balance-key' },
      h('span', { class: 'fx-positive' }, `${count.positive} positive`),
      h('span', {}, `${count.neutral} neutral`),
      h('span', { class: 'fx-negative' }, `${count.negative} negative`)),
    named ? h('p', { class: 'markets-note' },
      'Prices come from Yahoo Finance and may be delayed. Community outlook is the share of the newest StockTwits posts that their own authors tagged bullish rather than bearish. ',
      h('strong', {}, 'It is community sentiment, not a forecast or financial advice.')) : null,
    ui.filter === 'companies' ? companySummary(shown, markets) : null,
    ui.filter === 'all' && !ui.source
      ? (ui.section === 'all'
        ? topBlock(data.top, 'Biggest stories now', label)
        : topBlock((data.topBySection || {})[ui.section], `Biggest in ${label[ui.section]}`, label))
      : null,
    ui.filter === 'all' && !ui.source ? h('h3', { class: 'all-head' }, ui.section === 'all' ? 'All headlines by region, newest first' : 'All headlines, newest first') : null,
    list);
  body.scrollTop = scroll;
}
