'use strict';
// Price charts for the instruments the news names (stocks, ETFs, currencies,
// crypto, commodities), from the saved price history (history.js: ten years of
// Yahoo Finance daily prices, topped up) and Yahoo's hourly prices for the last
// month, with what the dashboard draws on them:
//   - moving averages (20, 50, 200 days) and key price levels: the nearest
//     support and resistance from recent swing lows and highs, the 52-week range;
//   - money flow: an estimate of buying or selling pressure from price and
//     volume (Chaikin Money Flow, 20 days). It is not actual fund flows, which
//     are not freely available; currencies have no volume, so no estimate;
//   - the saved headlines that named the instrument and where the price went after each;
//   - what the signals together lean towards, and the learner's prediction
//     (learn.js) with its tested record. Patterns from the past, not advice.

const { yahoo } = require('./history');

const MIN = 60e3;
const SYMBOL = /^[A-Z0-9^][A-Z0-9.\-^=]{0,14}$/;

// ---- indicators -------------------------------------------------------------------

function sma(points, n) {
  const out = new Array(points.length).fill(null);
  let sum = 0;
  points.forEach((p, i) => {
    sum += p.c;
    if (i >= n) sum -= points[i - n].c;
    if (i >= n - 1) out[i] = sum / n;
  });
  return out;
}

// Swing highs and lows: a bar whose high (low) is the highest (lowest) of the
// `w` bars on each side. Support = the highest swing low under the price;
// resistance = the lowest swing high above it. Looks back up to `back` bars.
function keyLevels(points, w = 5, back = 130) {
  const from = Math.max(w, points.length - back);
  const last = points[points.length - 1].c;
  let support = null;
  let resistance = null;
  for (let i = from; i < points.length - w; i++) {
    const win = points.slice(i - w, i + w + 1);
    if (points[i].h === Math.max(...win.map((p) => p.h)) && points[i].h > last && (resistance === null || points[i].h < resistance)) resistance = points[i].h;
    if (points[i].l === Math.min(...win.map((p) => p.l)) && points[i].l < last && (support === null || points[i].l > support)) support = points[i].l;
  }
  const year = points.slice(-252);
  return {
    support,
    resistance,
    high52: Math.max(...year.map((p) => p.h)),
    low52: Math.min(...year.map((p) => p.l)),
  };
}

// Chaikin Money Flow over n bars: above 0 = closes near the highs on heavy
// volume (buying pressure), below 0 = closes near the lows (selling pressure).
function moneyFlow(points, n = 20) {
  const win = points.slice(-n);
  const vol = win.reduce((s, p) => s + p.v, 0);
  if (!vol || win.filter((p) => p.v > 0).length < n * 0.8) return null;
  const mfv = win.reduce((s, p) => s + (p.h > p.l ? (((p.c - p.l) - (p.h - p.c)) / (p.h - p.l)) * p.v : 0), 0);
  return mfv / vol;
}

const pct = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b ? ((a - b) / b) * 100 : null);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// The price at (or just before) time t.
function priceAt(points, t) {
  let best = null;
  for (const p of points) { if (p.t <= t) best = p; else break; }
  return best;
}

// ---- signals ------------------------------------------------------------------------

const IMPACT_VALUE = { positive: 1, negative: -1, neutral: 0 };
const WEIGHTS = { news: 0.3, community: 0.15, trend: 0.25, flow: 0.15, momentum: 0.15 };

// Each part is between -1 (points down) and +1 (points up); null when unknown.
function signalParts({ daily, events, sentiment, now = Date.now() }) {
  const pts = daily.points;
  const last = pts[pts.length - 1];
  const ma20 = sma(pts, 20);
  const ma50 = sma(pts, 50);
  const m20 = ma20[ma20.length - 1];
  const m50 = ma50[ma50.length - 1];
  const parts = {};

  // News: impact of the last week's headlines, newer and Claude-rated ones counting more.
  const recent = events.filter((e) => now - e.at < 7 * 864e5);
  if (recent.length) {
    let s = 0;
    let w = 0;
    for (const e of recent) {
      const weight = (e.method === 'claude' ? 1 : 0.5) * Math.exp(-(now - e.at) / (48 * 3600e3));
      s += IMPACT_VALUE[e.impact] * weight;
      w += weight;
    }
    const pos = recent.filter((e) => e.impact === 'positive').length;
    const neg = recent.filter((e) => e.impact === 'negative').length;
    parts.news = { v: w ? clamp(s / w, -1, 1) : 0, text: `${recent.length} headline${recent.length === 1 ? '' : 's'} this week: ${pos} good, ${neg} bad` };
  } else parts.news = { v: null, text: 'Not in this week’s news' };

  // Community: the share of tagged StockTwits posts that are bullish.
  if (sentiment && sentiment.tagged >= 5) {
    const bull = sentiment.bullish / sentiment.tagged;
    parts.community = { v: clamp((bull - 0.5) * 2, -1, 1), text: `${Math.round(bull * 100)}% of ${sentiment.tagged} tagged StockTwits posts are bullish (${sentiment.symbol})` };
  } else parts.community = { v: null, text: sentiment && sentiment.tagged ? `Too few tagged posts (${sentiment.tagged})` : 'No community data' };

  // Trend: the price against its 20- and 50-day averages.
  if (Number.isFinite(m20) && Number.isFinite(m50)) {
    const v = last.c > m20 && m20 > m50 ? 1 : last.c < m20 && m20 < m50 ? -1 : last.c > m50 ? 0.4 : -0.4;
    parts.trend = { v, text: `Price ${last.c > m20 ? 'above' : 'below'} its 20-day average and ${last.c > m50 ? 'above' : 'below'} its 50-day average` };
  } else parts.trend = { v: null, text: 'Not enough history' };

  // Money flow, estimated from price and volume.
  const cmf = moneyFlow(pts);
  parts.flow = cmf === null
    ? { v: null, text: 'No volume data (currencies have none)' }
    : { v: clamp(cmf * 4, -1, 1), cmf, text: `${cmf > 0.05 ? 'Money flowing in' : cmf < -0.05 ? 'Money flowing out' : 'No clear flow'} (Chaikin money flow ${cmf.toFixed(2)}, 20 days)` };

  // Momentum: the last five sessions.
  const back5 = pts.length > 5 ? pts[pts.length - 6].c : null;
  const ch5 = pct(last.c, back5);
  parts.momentum = ch5 === null ? { v: null, text: 'Not enough history' } : { v: Math.tanh(ch5 / 4), change: ch5, text: `${ch5 >= 0 ? '+' : ''}${ch5.toFixed(1)}% in 5 sessions` };
  return parts;
}

function combine(parts) {
  let s = 0;
  let w = 0;
  for (const [k, p] of Object.entries(parts)) if (p.v !== null) { s += p.v * WEIGHTS[k]; w += WEIGHTS[k]; }
  if (!w) return { score: 0, lean: 'mixed', agree: 0, known: 0 };
  const score = s / w;
  const known = Object.values(parts).filter((p) => p.v !== null);
  const agree = known.filter((p) => Math.abs(p.v) >= 0.1 && Math.sign(p.v) === Math.sign(score)).length;
  return { score, lean: score > 0.15 ? 'up' : score < -0.15 ? 'down' : 'mixed', agree, known: known.length };
}

// ---- the module ------------------------------------------------------------------------

class Charts {
  constructor({ log, prices }) {
    this.log = log;
    this.prices = prices; // the saved daily history (history.js)
    this.cache = new Map(); // "SYM|range|interval" → { at, data }, for the hourly prices
    this.blockedUntil = 0;
  }

  // Daily prices: from the saved history, topped up when older than maxAgeMin.
  daily(symbol, maxAgeMin = 30) {
    return this.prices.daily(symbol, maxAgeMin);
  }

  async series(symbol, range, interval, ttlMin) {
    const key = `${symbol}|${range}|${interval}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < ttlMin * MIN) return hit.data;
    if (this.blockedUntil > Date.now()) { if (hit) return hit.data; throw new Error('Yahoo Finance asked us to slow down; try again in a few minutes'); }
    try {
      const data = await yahoo(symbol, range, interval);
      this.cache.set(key, { at: Date.now(), data });
      if (this.cache.size > 400) this.cache.delete(this.cache.keys().next().value);
      return data;
    } catch (e) {
      if (e.status === 429) this.blockedUntil = Date.now() + 10 * MIN;
      if (hit) return hit.data;
      throw e;
    }
  }

  // Everything the chart window shows for one instrument.
  // events: [{at, title, source, link, impact, method, why}] — the headlines that named it.
  async chart(symbol, { range = '6mo', events = [], sentiment = null, info = {}, prediction = null, newsStats = null, tone = null } = {}) {
    if (!SYMBOL.test(symbol)) throw new Error('Unknown symbol.');
    const daily = await this.daily(symbol, 30);
    if (daily.points.length < 2) throw new Error('No price history.');
    let hourly = null;
    try { hourly = await this.series(symbol, '1mo', '60m', 15); } catch { /* daily is enough */ }
    const pts = daily.points;
    const ma20 = sma(pts, 20);
    const ma50 = sma(pts, 50);
    const ma200 = sma(pts, 200);
    const levels = keyLevels(pts);
    const last = pts[pts.length - 1];
    const price = daily.meta.price || last.c;

    // The window shown: hourly bars for one month, daily bars otherwise.
    const days = { '1mo': 31, '3mo': 92, '6mo': 183, '1y': 366, '2y': 731, '5y': 1827, '10y': 3653 }[range] || 183;
    const since = Date.now() - days * 864e5;
    const useHourly = range === '1mo' && hourly && hourly.points.length > 20;
    const shownPts = useHourly ? hourly.points : pts.filter((p) => p.t >= since);
    const idx = pts.findIndex((p) => p.t >= since);
    const view = (arr) => (useHourly ? [] : arr.slice(idx < 0 ? 0 : idx));

    // Where the price went after each headline: from the bar at the headline's time to now.
    // Long ranges can hold thousands of saved headlines; the newest 600 are drawn.
    const fine = hourly && hourly.points.length ? hourly.points : null;
    const inRange = events.filter((e) => e.at >= (shownPts[0] ? shownPts[0].t : since));
    const marked = inRange.slice(-600).map((e) => {
      const ref = (fine && e.at >= fine[0].t ? priceAt(fine, e.at) : null) || priceAt(pts, e.at);
      const after = ref ? (fine && e.at >= fine[0].t ? priceAt(fine, e.at + 864e5) : priceAt(pts, e.at + 864e5)) : null;
      const out = {
        at: e.at,
        title: e.title,
        source: e.source,
        link: e.link,
        impact: e.impact,
        method: e.method,
        why: e.why || '',
        origin: e.origin || 'feed',
        price: ref ? ref.c : null,
        changeSince: ref ? pct(price, ref.c) : null,
        changeDay: ref && after && after.t > ref.t && Date.now() - e.at > 864e5 ? pct(after.c, ref.c) : null,
      };
      if (tone) out.tone = tone(e.title);
      return out;
    });

    const parts = signalParts({ daily, events, sentiment });
    const overall = combine(parts);
    const dist = (x) => (Number.isFinite(x) ? pct(x, price) : null);
    return {
      symbol,
      name: info.name || symbol,
      kind: info.kind || 'stock',
      currency: daily.meta.currency,
      exchange: daily.meta.exchange,
      type: daily.meta.type,
      price,
      asOf: daily.meta.asOf,
      change1d: pct(price, pts.length > 1 ? pts[pts.length - 2].c : null),
      range,
      interval: useHourly ? '1h' : '1d',
      points: shownPts,
      ma20: view(ma20),
      ma50: view(ma50),
      levels: {
        resistance: { v: levels.resistance, dist: dist(levels.resistance) },
        support: { v: levels.support, dist: dist(levels.support) },
        high52: { v: levels.high52, dist: dist(levels.high52) },
        low52: { v: levels.low52, dist: dist(levels.low52) },
        ma50: { v: ma50[ma50.length - 1], dist: dist(ma50[ma50.length - 1]) },
        ma200: { v: ma200[ma200.length - 1], dist: dist(ma200[ma200.length - 1]) },
      },
      events: marked,
      eventsInRange: inRange.length,
      eventsSaved: events.length,
      history: { days: pts.length, from: pts[0].t },
      signals: { parts, ...overall },
      prediction,
      newsStats,
      sources: ['Yahoo Finance (may be delayed)', sentiment ? 'StockTwits' : null, 'your news feeds and Google News'].filter(Boolean),
    };
  }

  // Just the signals, for ranking many instruments (daily bars only).
  async signals(symbol, { events = [], sentiment = null, maxAgeMin = 30 } = {}) {
    const daily = await this.daily(symbol, maxAgeMin);
    if (daily.points.length < 30) throw new Error('Not enough history.');
    const parts = signalParts({ daily, events, sentiment });
    const pts = daily.points;
    return { price: daily.meta.price || pts[pts.length - 1].c, currency: daily.meta.currency, change1d: pct(daily.meta.price || pts[pts.length - 1].c, pts[pts.length - 2].c), parts, ...combine(parts) };
  }
}

module.exports = { Charts, sma, keyLevels, moneyFlow, signalParts, combine };
