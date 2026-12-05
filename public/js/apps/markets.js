// Markets: the shares, funds, currencies, crypto and commodities Vault OS knows.
// Today's picks (up to five leaning up, five leaning down), ranked by the
// learner's prediction — the chance each is higher in five sessions — with the
// record of earlier days; what the learner learned and how it tested; and for
// each instrument a chart of up to ten years with its saved headlines, key price
// levels, money flow, the prediction's likely range, and what news did to its
// price before. Patterns from the past, not advice.

import { h, fill, getJson, timeAgo, plural, safeHref } from '../util.js';
import { priceChart, fmtPrice, fmtPct } from '../pricechart.js';

const KIND = { stock: 'Shares', etf: 'Funds and indices', forex: 'Currencies', crypto: 'Crypto', commodity: 'Commodities' };
const KIND_ONE = { stock: 'share', etf: 'fund', forex: 'currency', crypto: 'crypto', commodity: 'commodity' };
const PART = { news: 'News', community: 'Community', trend: 'Trend', flow: 'Money flow', momentum: 'Momentum' };
const LEAN = { up: 'Signals lean up', down: 'Signals lean down', mixed: 'Signals are mixed' };
const FEAT = { ma20: '20-day average', ma50: '50-day average', ma200: '200-day average', mom5: '5-session move', mom20: '20-session move', flow: 'Money flow', surge: 'Unusual volume', range: '52-week range', vol: 'Jumpiness', news: 'Headline tone', newsN: 'Amount of news' };
const RANGES = [['1mo', '1M'], ['3mo', '3M'], ['6mo', '6M'], ['1y', '1Y'], ['2y', '2Y'], ['5y', '5Y'], ['10y', '10Y']];
const KEY = 'vaultos.markets';
const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } })();
const dayFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const dateFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const pc = (v, d = 0) => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : '—');

const move = (v) => (Number.isFinite(v) ? h('span', { class: `move move--${v > 0 ? 'up' : v < 0 ? 'down' : 'flat'}` }, `${v > 0 ? '▲' : v < 0 ? '▼' : '■'} ${fmtPct(v)}`) : h('span', { class: 'quiet' }, '—'));

// A bar from the middle: left (red) for down, right (blue) for up.
function lean(v) {
  const w = Math.min(50, Math.abs(v || 0) * 50);
  return h('span', { class: 'lean-bar', 'aria-hidden': 'true' },
    h('i', { class: v >= 0 ? 'up' : 'down', style: v >= 0 ? `left:50%;width:${w}%` : `left:${50 - w}%;width:${w}%` }));
}

// The chance it is higher in five sessions, as a number with the lean bar under it.
function chanceCell(p) {
  return h('span', { class: 'mk-chance', title: `Chance it is higher in 5 sessions: ${pc(p)}` },
    h('span', { class: p >= 0.5 ? 'up' : 'down' }, p >= 0.5 ? `${pc(p)} ↑` : `${pc(1 - p)} ↓`), lean((p - 0.5) * 5));
}

export function mountMarkets(body, ctx, params = {}) {
  const ui = { symbol: params.symbol || saved.symbol || null, range: saved.range || '6mo', chart: null, error: '', loading: false };
  const remember = () => { try { localStorage.setItem(KEY, JSON.stringify({ symbol: ui.symbol, range: ui.range })); } catch { /* not kept */ } };
  const left = h('div', { class: 'mk-left' });
  const right = h('section', { class: 'mk-right', 'aria-live': 'polite' });
  fill(body, h('div', { class: 'mk-view' }, left, right));
  const cache = new Map();

  function row(r, onPick) {
    const hasP = Number.isFinite(r.p);
    return h('li', { class: `mk-row${ui.symbol === r.ticker ? ' is-on' : ''}` },
      h('button', { type: 'button', onclick: () => onPick(r.ticker), title: (r.reasons || []).map((x) => `${x.text} → points ${x.push}`).join('\n') || null },
        h('span', { class: 'mk-name' }, r.name, h('small', {}, ` ${r.ticker}`)),
        h('span', { class: 'chip' }, KIND_ONE[r.kind] || r.kind),
        hasP ? chanceCell(r.p) : r.score !== undefined && r.score !== null ? lean(r.score) : h('span'),
        h('span', { class: 'mk-num' }, move(r.change1d !== undefined && r.change1d !== null ? r.change1d : r.quote && r.quote.dayPct))));
  }

  function picksBlock(p, learning) {
    const list = p.today || p.preview || { long: [], short: [] };
    const byPrediction = (p.today ? p.today.method === 'prediction' : (p.ranked || []).some((r) => Number.isFinite(r.p)));
    const side = (title, rows, note) => h('div', { class: 'mk-side' },
      h('h4', {}, title),
      rows.length ? h('ol', { class: 'mk-list' }, rows.map((r) => {
        const full = (p.ranked || []).find((x) => x.ticker === r.ticker) || r;
        return row({ ...full }, select);
      })) : h('p', { class: 'quiet' }, note));
    return h('div', { class: 'pane-sec' },
      h('h3', {}, 'Today’s picks', h('span', { class: 'quiet' }, p.today ? ` — fixed ${timeAgo(p.today.at)}` : ' — the list is fixed at 07:00; this is the ranking now')),
      h('p', { class: 'mk-note' }, byPrediction
        ? `Ranked by the learner’s prediction: the chance each instrument is higher (long) or lower (short) in five trading sessions, learned from up to ten years of its prices and its saved headlines, nudged a little by the StockTwits community. A pick needs a chance of ${pc(p.thresholds ? p.thresholds.long : 0.55)} or more. Patterns from the past, not advice — the record below shows how earlier picks went.`
        : 'Ranked by what five signals lean towards: the news, the StockTwits community, the trend, money flow (estimated from volume) and momentum. A pick needs three signals agreeing. The learner replaces this once it has run. Not advice.'),
      h('div', { class: 'mk-sides' },
        side('Leaning up — long', list.long, byPrediction ? 'Nothing has a 55% chance or more of being higher.' : 'Nothing has three signals pointing up right now.'),
        side('Leaning down — short', list.short, byPrediction ? 'Nothing has a 55% chance or more of being lower.' : 'Nothing has three signals pointing down right now.')),
      p.updatedAt ? h('p', { class: 'src' }, `${plural((p.ranked || []).length, 'instrument')} ranked ${timeAgo(p.updatedAt)}.`) : h('p', { class: 'src' }, p.updating ? 'Ranking now…' : 'The first ranking runs a minute or two after Vault OS starts.'),
      learning && learning.record && learning.record.judged ? h('p', { class: 'src' }, `Predictions judged so far (five sessions after each day): ${learning.record.right} of ${learning.record.judged} right (${pc(learning.record.acc)}); when the chance was 55% or more one way: ${learning.record.conf ? `${pc(learning.record.confAcc)} of ${learning.record.conf}` : 'none yet'}.`) : null);
  }

  function recordBlock(p) {
    if (!p.record || !p.record.length) return null;
    const pctRight = p.hits.judged ? Math.round((p.hits.right / p.hits.judged) * 100) : null;
    return h('details', { class: 'pane-sec mk-record' },
      h('summary', {}, h('b', {}, 'Record of earlier picks: '),
        p.hits.judged ? `${p.hits.right} of ${p.hits.judged} went the signalled way (${pctRight}%)` : 'nothing to judge yet — a pick is judged from the day after'),
      p.record.map((d) => h('div', { class: 'mk-day' },
        h('h4', {}, d.day),
        d.rows.length ? h('ul', { class: 'mk-list' }, d.rows.map((r) => h('li', { class: 'mk-rec' },
          h('span', { class: `chip side-${r.side}` }, r.side),
          h('button', { type: 'button', class: 'linkish', onclick: () => select(r.ticker) }, r.name),
          h('span', { class: 'quiet' }, ` at ${fmtPrice(r.price)}${Number.isFinite(r.p) ? ` · ${r.side === 'short' ? pc(1 - r.p) : pc(r.p)} chance` : ''}`),
          move(r.move),
          r.right === true ? h('span', { class: 'ok' }, ' ✓') : r.right === false ? h('span', { class: 'bad' }, ' ✗') : null))) : h('p', { class: 'quiet' }, 'No picks that day.'))));
  }

  // What the learner learned and how it did on the years it never saw.
  function learningBlock(lv, mem) {
    if (!lv) return null;
    const kinds = Object.entries(lv.kinds || {});
    const head = lv.running
      ? `Learning now${lv.progress ? ` — ${lv.progress.stage}${lv.progress.total ? ` ${lv.progress.done} of ${lv.progress.total}` : ''}` : ''}`
      : lv.at ? `Learned ${timeAgo(lv.at)}` : 'Not learned yet — it runs a few minutes after Vault OS starts, then every morning at 06:30';
    const edge = kinds.filter(([, v]) => { const f = v.folds && v.folds[v.folds.length - 1]; return f && f.acc > f.naive + 0.005; }).map(([k]) => (KIND[k] || k).toLowerCase());
    const gist = !kinds.length ? '' : edge.length ? `; beat guessing the common direction last year for ${edge.join(', ')}` : '; no tested edge yet';
    return h('details', { class: 'pane-sec mk-learn' },
      h('summary', {}, h('b', {}, 'What it learned and how it tested: '), head, gist),
      kinds.length ? h('table', { class: 'mk-levels' },
        h('thead', {}, h('tr', {}, ['', 'Trading days', 'Right, last year', 'Always the common way', 'When 55%+ sure'].map((t) => h('th', {}, t)))),
        h('tbody', {}, kinds.map(([k, v]) => {
          const f = v.folds && v.folds[v.folds.length - 1];
          return h('tr', {},
            h('th', {}, KIND[k] || k),
            h('td', {}, v.n ? `${v.n.toLocaleString('en-GB')} (${v.symbols})` : v.skipped || '—'),
            h('td', { class: f && f.acc > f.naive + 0.005 ? 'ok' : null }, f ? pc(f.acc, 1) : '—'),
            h('td', {}, f ? pc(f.naive, 1) : '—'),
            h('td', {}, f && f.conf ? `${pc(f.confAcc, 1)} of ${f.conf.toLocaleString('en-GB')}` : '—'));
        }))) : null,
      kinds.length ? h('p', { class: 'mk-note' }, '“Right, last year” = a model trained only on the years before was tested on the last twelve months. Beating “always the common way” (guessing whichever direction was more common) is what counts; markets rarely give more than a few points.') : null,
      kinds.length ? h('div', {}, kinds.filter(([, v]) => v.weights).map(([k, v]) => {
        const top = [...v.weights].sort((a, b) => Math.abs(b.w) - Math.abs(a.w)).slice(0, 4);
        return h('p', { class: 'mk-note' }, h('b', {}, `${KIND[k]}: `), 'weighs most ', top.map((w) => `${FEAT[w.id] || w.id} (${w.w >= 0 ? 'higher → up' : 'higher → down'})`).join(', '), '.');
      })) : null,
      lv.words ? h('div', {},
        h('h4', {}, 'Words in headlines'),
        lv.words.skipped ? h('p', { class: 'mk-note' }, `Not learned yet: ${lv.words.skipped}. The last twelve months of headlines are being filled in.`)
          : [h('p', { class: 'mk-note' }, `From ${lv.words.n.toLocaleString('en-GB')} headlines with the price before and after. On the newest ${lv.words.test.toLocaleString('en-GB')} it never saw, it called the next close (against the market) right ${pc(lv.words.acc, 1)} of the time, against ${pc(lv.words.naive, 1)} for always the common way — ${lv.words.useful ? 'a small edge, so the chart shows each headline’s learned tone' : 'no edge yet, so it is not used'}.`),
            h('p', { class: 'mk-words' }, h('span', { class: 'quiet' }, 'Before rises: '), lv.words.top.up.slice(0, 10).map((x) => h('span', { class: 'chip up' }, x[0]))),
            h('p', { class: 'mk-words' }, h('span', { class: 'quiet' }, 'Before falls: '), lv.words.top.down.slice(0, 10).map((x) => h('span', { class: 'chip down' }, x[0])))]) : null,
      mem ? h('p', { class: 'src' },
        mem.prices ? `${mem.prices.bars.toLocaleString('en-GB')} days of prices for ${mem.prices.symbols} instruments` : '',
        mem.events ? `; ${mem.events.events.toLocaleString('en-GB')} headlines saved` : '',
        mem.collector ? `; the last ${mem.collector.months} months ${Math.round((mem.collector.done / Math.max(1, mem.collector.total)) * 100)}% filled in` : '',
        '. Sources: Yahoo Finance, your news feeds, Google News, StockTwits.') : null);
  }

  function namedBlock(list) {
    if (!list.length) return h('p', { class: 'quiet' }, 'No instrument named in the news yet.');
    const groups = Object.keys(KIND).map((k) => [k, list.filter((x) => x.kind === k)]).filter(([, l]) => l.length);
    return h('div', { class: 'pane-sec' },
      h('h3', {}, 'Named in the news', h('span', { class: 'quiet' }, ' — your feeds, last 30 days, newest first')),
      groups.map(([k, l]) => h('div', { class: 'mk-group' },
        h('h4', {}, `${KIND[k]} (${l.length})`),
        h('ol', { class: 'mk-list' }, l.slice(0, 25).map((r) => row(r, select))))));
  }

  function drawLeft() {
    const m = ctx.store.get('markets');
    if (!m) { fill(left, h('p', { class: 'empty' }, ctx.store.error('markets') || 'Reading the markets…')); return; }
    fill(left, outlookBlock(m.outlook), picksBlock(m.picks, m.learning), recordBlock(m.picks), learningBlock(m.learning, m.memory), namedBlock(m.instruments));
  }

  // ---- the outlook: direction, horizon, confidence, reasons, and its measured record ----------

  const ARROW = { up: '▲', down: '▼', unclear: '■' };
  const OPART = { trend: 'Trend', momentum: 'Momentum', news: 'News', learner: 'Learner', community: 'Community' };
  const callChip = (x) => (x ? h('span', { class: `mk-call mk-call--${x.dir}`, title: `${pc(x.p)} chance higher${x.confWhy ? `; confidence lowered: ${x.confWhy}` : ''}` }, `${ARROW[x.dir]} ${x.dir}`, h('small', {}, ` ${x.conf}`)) : h('span', { class: 'quiet' }, '—'));

  function outlookBlock(o) {
    if (!o) return null;
    const row = (r) => h('li', { class: `mk-row${ui.symbol === r.ticker ? ' is-on' : ''}` },
      h('button', { type: 'button', onclick: () => select(r.ticker), title: r.h5 && r.h5.reasons ? r.h5.reasons.map((x) => x.text).join('\n') : null },
        h('span', { class: 'mk-name' }, r.name, h('small', {}, ` ${r.ticker}`), h('small', { class: 'mk-ol-h1' }, 'next session ', callChip(r.h1))),
        callChip(r.h5),
        h('span', { class: 'mk-num' }, move(r.change1d))));
    const L = o.record.live;
    const recRow = (hz, label) => {
      const l = L[hz];
      const w = o.weights[hz] || {};
      const bt = w.backtest;
      return h('tr', {},
        h('th', {}, label),
        h('td', {}, l.calls ? `${pc(l.acc)} (${l.hits} of ${l.calls})` : l.made ? `${l.made} logged, ${l.judged} judged` : 'none yet'),
        h('td', {}, l.judged ? String(l.unclear) : '—'),
        h('td', {}, bt && bt.calls ? `${pc(bt.acc)} of ${bt.calls.toLocaleString('en-GB')}` : '—'),
        h('td', {}, bt ? pc(bt.upShare) : '—'));
    };
    const confRow = (hz) => {
      const l = L[hz];
      const bt = o.weights[hz] && o.weights[hz].backtest;
      return h('tr', {}, h('th', {}, `${hz === 1 ? 'Next session' : 'Next 5'}`), ...['low', 'medium', 'high'].map((c, i) => {
        const a = l.byConf[i];
        const b = bt && bt.byConf ? bt.byConf[i] : null;
        return h('td', {}, `${a.calls ? `${pc(a.acc)} of ${a.calls}` : '—'}${b && b.calls ? ` · bt ${pc(b.acc)} of ${b.calls.toLocaleString('en-GB')}` : ''}`);
      }));
    };
    const weights = (hz) => {
      const w = o.weights[hz];
      return w ? h('p', { class: 'mk-note' }, h('b', {}, `${hz === 1 ? 'Next session' : 'Next 5 sessions'}: `), w.parts.map((p) => `${OPART[p.id]} ${p.w >= 0 ? '+' : '−'}${Math.abs(p.w).toFixed(2)}`).join(', '), ` — ${w.source}.`) : null;
    };
    return h('div', { class: 'pane-sec mk-outlook' },
      h('h3', {}, 'Outlook', h('span', { class: 'quiet' }, o.at ? ` — ${o.instruments} instruments, worked out ${timeAgo(o.at)}` : ' — worked out a minute or two after Vault OS starts')),
      h('p', { class: 'mk-note' }, 'Which way each instrument leans over the next session (1) and the next five (5), how sure, and why — from its saved prices (trend, momentum), its saved headlines of the last week, the learner and the StockTwits community. Every day’s outlooks are logged and scored when the sessions close. Informational only — not financial advice.'),
      o.counts ? h('p', { class: 'src' }, `Next 5 sessions: ${o.counts.up} lean up, ${o.counts.down} down, ${o.counts.unclear} unclear.`) : null,
      h('div', { class: 'mk-sides' },
        h('div', { class: 'mk-side' }, h('h4', {}, 'Leans up most'), o.up.length ? h('ol', { class: 'mk-list' }, o.up.slice(0, 6).map(row)) : h('p', { class: 'quiet' }, 'Nothing leans up clearly.')),
        h('div', { class: 'mk-side' }, h('h4', {}, 'Leans down most'), o.down.length ? h('ol', { class: 'mk-list' }, o.down.slice(0, 6).map(row)) : h('p', { class: 'quiet' }, 'Nothing leans down clearly.'))),
      h('details', { class: 'mk-outlook-rec' },
        h('summary', {}, h('b', {}, 'Hit rate: '),
          [1, 5].map((hz) => (L[hz].calls ? `${hz === 1 ? 'next session' : 'next 5'} ${pc(L[hz].acc)} of ${L[hz].calls}` : `${hz === 1 ? 'next session' : 'next 5'}: not judged yet`)).join(' · '),
          (() => { const b5 = o.weights[5] && o.weights[5].backtest; return b5 && b5.calls ? ` · backtest (5) ${pc(b5.acc)}` : ''; })()),
        h('table', { class: 'mk-levels' },
          h('thead', {}, h('tr', {}, ['', 'Right (logged)', 'Unclear', 'Backtest, last year', 'Rose (backtest)'].map((x) => h('th', {}, x)))),
          h('tbody', {}, recRow(1, 'Next session'), recRow(5, 'Next 5 sessions'))),
        h('p', { class: 'mk-note' }, '“Right” counts the up and down calls whose direction came true at the close; unclear ones (between 46% and 54%) are not calls. “Rose” is how often prices rose at all — a method has to beat that share to be worth anything. The backtest replays the last year with trend, momentum and news only; the learner and the community cannot be replayed honestly.'),
        h('h4', {}, 'By confidence'),
        h('table', { class: 'mk-levels' }, h('thead', {}, h('tr', {}, ['', 'Low', 'Medium', 'High'].map((x) => h('th', {}, x)))), h('tbody', {}, confRow(1), confRow(5))),
        h('p', { class: 'mk-note' }, 'Confidence comes from how far the chance is from even; it is lowered a step when the record at that level has not been right more than half the time.'),
        h('h4', {}, 'Weights in use'),
        weights(1), weights(5),
        h('p', { class: 'mk-note' }, `Fitted again every day on the backtest and the logged record; new weights replace the old only when they do better on the newest 30% of days they were not fitted on.${o.fittedAt ? ` Last fitted ${timeAgo(o.fittedAt)}.` : ''}${o.record.since ? ` Logged since ${o.record.since}.` : ''}`)));
  }

  function outlookOne(c) {
    const o = c.outlook;
    if (!o) return h('div', { class: 'pane-sec mk-pred' }, h('h3', {}, 'Outlook'), h('p', { class: 'quiet' }, 'No outlook yet: it needs at least 60 sessions of saved prices.'));
    const hz = (k, label) => {
      const x = o.horizons[k];
      return h('div', { class: `mk-ol mk-ol--${x.dir}` },
        h('span', { class: 'quiet' }, label),
        h('b', {}, `${ARROW[x.dir]} ${x.dir}`),
        h('span', {}, `${pc(x.p)} chance higher · ${x.conf} confidence`),
        x.confWhy ? h('span', { class: 'quiet' }, `lowered: ${x.confWhy}`) : null,
        x.reasons.length ? h('ul', { class: 'mk-reasons' }, x.reasons.map((r) => h('li', { 'data-push': r.push }, r.text, h('span', { class: 'quiet' }, ` → points ${r.push}`)))) : null);
    };
    const samples = c.samples || [];
    return h('div', { class: 'pane-sec mk-pred' },
      h('h3', {}, 'Outlook', h('span', { class: 'quiet' }, ` — worked out ${timeAgo(o.at)} from saved data`)),
      h('div', { class: 'mk-ol-pair' }, hz(1, 'Next session'), hz(5, 'Next 5 sessions')),
      h('table', { class: 'mk-parts' }, h('tbody', {}, Object.entries(OPART).map(([k, label]) => {
        const p = o.parts[k] || { v: null, text: '' };
        return h('tr', {}, h('th', {}, label), h('td', { class: 'mk-bar' }, p.v === null ? h('span', { class: 'quiet' }, 'n/a') : lean(p.v)), h('td', {}, p.text));
      }))),
      samples.length ? h('p', { class: 'src' }, `${plural(samples.length, 'price sample')} saved in the last 7 days (${dayFmt.format(samples[0][0])} – ${dayFmt.format(samples[samples.length - 1][0])}); older samples are kept as one row a day.`) : h('p', { class: 'src' }, 'No price samples saved in the last 7 days yet.'),
      h('p', { class: 'mk-note' }, 'Each part runs from −1 (down) to +1 (up); the weights add them into the chance. Informational only — not financial advice. News it has not seen, events and large orders move prices in ways no pattern shows.'));
  }

  function partsTable(sig) {
    return h('table', { class: 'mk-parts' },
      h('tbody', {}, Object.entries(PART).map(([k, label]) => {
        const p = sig.parts[k] || { v: null, text: '' };
        return h('tr', {},
          h('th', {}, label),
          h('td', { class: 'mk-bar' }, p.v === null ? h('span', { class: 'quiet' }, 'n/a') : lean(p.v)),
          h('td', {}, p.text));
      })));
  }

  function levelsTable(c) {
    const rows = [['resistance', 'Resistance — nearest swing high above'], ['support', 'Support — nearest swing low below'], ['high52', '52-week high'], ['low52', '52-week low'], ['ma50', '50-day average'], ['ma200', '200-day average']];
    return h('table', { class: 'mk-levels' }, h('tbody', {}, rows.map(([k, label]) => {
      const L = c.levels[k] || {};
      return h('tr', {}, h('th', {}, label), h('td', {}, Number.isFinite(L.v) ? fmtPrice(L.v) : '—'), h('td', { class: 'quiet' }, Number.isFinite(L.dist) ? `${fmtPct(L.dist)} from now` : ''));
    })));
  }

  function predictionBlock(c) {
    const pr = c.prediction;
    if (!pr) {
      return h('div', { class: 'pane-sec mk-pred' }, h('h3', {}, 'Prediction — next 5 trading sessions'),
        h('p', { class: 'quiet' }, 'No prediction yet: the learner needs at least a year of this instrument’s prices and runs a few minutes after Vault OS starts.'));
    }
    const up = pr.p >= 0.5;
    const t = pr.tested;
    const edge = t ? t.acc - t.naive : null;
    return h('div', { class: 'pane-sec mk-pred' },
      h('h3', {}, 'Prediction — next 5 trading sessions', h('span', { class: 'quiet' }, ` — learned ${timeAgo(pr.learnedAt)}`)),
      h('div', { class: 'mk-pred-main' },
        h('div', { class: `mk-pred-p ${up ? 'up' : 'down'}` },
          h('b', {}, pc(up ? pr.p : 1 - pr.p)),
          h('span', {}, up ? 'chance it is higher' : 'chance it is lower'),
          h('span', { class: 'mk-pred-bar', 'aria-hidden': 'true' }, h('i', { style: `left:${Math.min(pr.p, 0.5) * 100}%;width:${Math.abs(pr.p - 0.5) * 100}%` }))),
        pr.band ? h('div', { class: 'mk-pred-band' },
          h('span', { class: 'quiet' }, 'Likely range in 5 sessions (8 times in 10):'),
          h('b', {}, `${fmtPrice(pr.band.lo)} – ${fmtPrice(pr.band.hi)} ${c.currency || ''}`),
          h('span', { class: 'quiet' }, `${fmtPct(pr.band.loPct)} to ${fmtPct(pr.band.hiPct)} from ${fmtPrice(pr.price)}; middle ${fmtPrice(pr.band.mid)}`)) : null),
      pr.reasons.length ? h('div', {}, h('h4', {}, 'What weighs most'),
        h('ul', { class: 'mk-reasons' }, pr.reasons.map((r) => h('li', { 'data-push': r.push }, r.text, h('span', { class: 'quiet' }, ` → points ${r.push}`))))) : null,
      t ? h('p', { class: 'mk-note' },
        `How sure: a model for ${KIND[pr.kind] ? KIND[pr.kind].toLowerCase() : pr.kind}, trained only on earlier years, was right ${pc(t.acc, 1)} of the time over the last twelve months; always guessing the more common direction was right ${pc(t.naive, 1)}. `,
        edge > 0.005 ? 'A small edge.' : 'No edge — treat this as weak.',
        pr.own && pr.own.n ? ` For ${c.name} itself: ${pc(pr.own.acc, 1)} of ${pr.own.n} days.` : '') : null,
      h('p', { class: 'mk-note' }, 'Learned from up to ten years of this instrument’s prices and its saved headlines. News it has not seen yet, events and large orders move prices in ways no pattern shows. Not advice.'));
  }

  function newsStatsBlock(c) {
    const ns = c.newsStats;
    if (!ns || !ns.n) return null;
    const row = (label, g) => h('tr', {},
      h('th', {}, label),
      h('td', {}, g.n ? g.n.toLocaleString('en-GB') : '0'),
      h('td', {}, g.n ? pc(g.up) : '—'),
      h('td', {}, Number.isFinite(g.avg1) ? fmtPct(g.avg1) : '—'),
      h('td', {}, Number.isFinite(g.avg5) ? fmtPct(g.avg5) : '—'));
    return h('div', { class: 'pane-sec' },
      h('h3', {}, 'What the news did before', h('span', { class: 'quiet' }, ` — ${plural(ns.n, 'saved headline')} since ${dateFmt.format(ns.since)}`)),
      h('table', { class: 'mk-levels' },
        h('thead', {}, h('tr', {}, ['', 'Headlines', 'Rose by the next close', 'Average next close', 'Average 5 sessions'].map((x) => h('th', {}, x)))),
        h('tbody', {}, row('Good news', ns.positive), row('Bad news', ns.negative), row('Neutral', ns.neutral))),
      h('p', { class: 'mk-note' }, 'From the close before each headline. Good or bad is the keyword guess or Claude’s rating. Many headlines come after the move they report, so this shows what followed, not what caused it.'));
  }

  function eventsList(c) {
    const ev = [...(c.events || [])].reverse();
    if (!ev.length) return h('p', { class: 'quiet' }, 'No saved headline named it in this range.');
    return h('ul', { class: 'mini-news mk-events' }, ev.slice(0, 25).map((e) => {
      const href = safeHref(e.link);
      return h('li', { 'data-impact': e.impact },
        href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, e.title) : e.title,
        h('span', { class: 'm' }, `${dayFmt.format(e.at)} · ${e.source} · ${e.impact} impact${e.method === 'claude' ? '' : ' (keyword guess)'}${Number.isFinite(e.tone) ? ` · learned tone ${pc(e.tone)} up` : ''}`),
        h('span', { class: 'm' }, Number.isFinite(e.price) ? `Price then ${fmtPrice(e.price)}; since then ${fmtPct(e.changeSince)}${Number.isFinite(e.changeDay) ? `; one day later ${fmtPct(e.changeDay)}` : ''}` : 'No price at that time'));
    }));
  }

  function drawRight() {
    if (!ui.symbol) {
      fill(right, h('div', { class: 'empty-state' }, h('h3', {}, 'Pick an instrument'),
        h('p', { class: 'quiet' }, 'Choose one from today’s picks or from the list, or press Chart on a company in the News window.')));
      return;
    }
    const c = ui.chart;
    const head = h('div', { class: 'mk-head' },
      h('div', {},
        h('h2', {}, c ? c.name : ui.symbol, h('small', {}, ` ${ui.symbol}`)),
        c ? h('p', { class: 'sub' }, [KIND[c.kind] ? KIND_ONE[c.kind] : c.kind, c.exchange, c.asOf ? `price as of ${dayFmt.format(c.asOf)}` : null].filter(Boolean).join(' · ')) : null),
      c ? h('div', { class: 'mk-price' }, h('b', {}, `${fmtPrice(c.price)} ${c.currency}`), move(c.change1d)) : null,
      h('div', { class: 'seg', role: 'group', 'aria-label': 'Range' }, RANGES.map(([id, t]) => h('button', {
        type: 'button', 'aria-pressed': String(ui.range === id), onclick: () => { ui.range = id; remember(); load(); },
      }, t))));
    if (ui.error) { fill(right, head, h('p', { class: 'err' }, ui.error)); return; }
    if (!c) { fill(right, head, h('p', { class: 'empty' }, 'Loading the chart…')); return; }
    const width = Math.max(320, Math.floor(right.clientWidth - 4));
    const sig = c.signals;
    const pr = c.prediction;
    const cone = pr && pr.band && c.interval === '1d' && ['1mo', '3mo', '6mo', '1y'].includes(c.range) ? { steps: pr.horizon, lo: pr.band.lo, mid: pr.band.mid, hi: pr.band.hi, from: pr.price } : null;
    fill(right, head,
      priceChart(c, { width, height: Math.round(Math.min(440, Math.max(260, width * 0.42))), forecast: cone }),
      h('p', { class: 'mk-legend' },
        h('i', { class: 'lg-price' }), 'price', h('i', { class: 'lg-ma20' }), '20-day average', h('i', { class: 'lg-ma50' }), '50-day average',
        h('i', { class: 'lg-sup' }), 'support', h('i', { class: 'lg-res' }), 'resistance',
        h('i', { class: 'lg-dot pos' }), 'good news', h('i', { class: 'lg-dot neg' }), 'bad news', h('i', { class: 'lg-dot neu' }), 'neutral news',
        cone ? [h('i', { class: 'lg-cone' }), 'likely range, next 5 sessions'] : null),
      h('p', { class: 'src' }, `${plural(c.eventsInRange, 'saved headline')} in this range (${c.eventsSaved.toLocaleString('en-GB')} in all) · price history since ${dateFmt.format(c.history.from)}.`),
      outlookOne(c),
      predictionBlock(c),
      h('div', { class: 'pane-sec' },
        h('h3', {}, LEAN[sig.lean], h('span', { class: 'quiet' }, ` — ${sig.agree} of ${sig.known} signals agree`)),
        partsTable(sig),
        h('p', { class: 'mk-note' }, 'The five signals as they stand now. Money flow is estimated from price and volume (Chaikin money flow), not actual fund flows. Community = what StockTwits posters tagged their own posts.')),
      h('div', { class: 'pane-sec' }, h('h3', {}, 'Key price levels'), levelsTable(c)),
      newsStatsBlock(c),
      h('div', { class: 'pane-sec' }, h('h3', {}, 'The news and where the price went'), eventsList(c)),
      h('p', { class: 'src' }, `Sources: ${c.sources.join(', ')}.`));
  }

  async function load() {
    if (!ui.symbol) { drawRight(); return; }
    const key = `${ui.symbol}|${ui.range}`;
    const hit = cache.get(key);
    ui.error = '';
    if (hit && Date.now() - hit.at < 120e3) { ui.chart = hit.v; drawRight(); return; }
    ui.chart = ui.chart && ui.chart.symbol === ui.symbol ? ui.chart : null;
    drawRight();
    try {
      const v = await getJson(`/api/markets/chart?symbol=${encodeURIComponent(ui.symbol)}&range=${ui.range}`);
      cache.set(key, { at: Date.now(), v });
      if (`${ui.symbol}|${ui.range}` === key) { ui.chart = v; drawRight(); }
    } catch (e) {
      ui.error = e.message;
      drawRight();
    }
  }

  function select(sym) {
    ui.symbol = sym;
    ui.chart = null;
    remember();
    drawLeft();
    load();
    if (right.offsetTop > left.offsetTop + 40) body.scrollTo({ top: right.offsetTop - 8, behavior: 'smooth' });
  }

  let resizeT = null;
  const ro = new ResizeObserver(() => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (ui.chart) drawRight(); }, 150); });
  ro.observe(right);
  const off = ctx.store.on('markets', drawLeft);
  ctx.store.ensure('markets');
  drawLeft();
  load();
  return {
    params(p) { if (p.symbol) select(p.symbol); },
    unmount() { off(); ro.disconnect(); },
  };
}
