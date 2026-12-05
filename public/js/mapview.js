// A choropleth map in SVG: shapes coloured into five classes, hover tooltip,
// click to pick, wheel to zoom and drag to pan. Shapes that share an id
// (a merged municipality) act as one place.

import { h, s, fill } from './util.js';

export function createMap({ width, height, items, label, zoom = false, onPick, tooltip }) {
  const g = s('g');
  const pins = s('g');
  const svg = s('svg', { class: 'mapview', viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': label }, g, pins);
  const tip = h('div', { class: 'tip', hidden: true });
  const box = h('div', { class: 'mapbox' }, svg, tip);
  const byId = new Map();
  for (const it of items) {
    const el = it.tiny && it.lab
      ? s('circle', { cx: it.lab[0], cy: it.lab[1], r: 2.4, class: 'shape' })
      : s('path', { d: it.d, class: 'shape' });
    el.dataset.id = it.id;
    g.append(el);
    if (!byId.has(it.id)) byId.set(it.id, []);
    byId.get(it.id).push({ el, it });
  }

  let view = { x: 0, y: 0, w: width, h: height };
  const setView = (v) => {
    const minW = width / 14;
    const w = Math.min(width, Math.max(minW, v.w));
    const hh = (w / width) * height;
    view = { w, h: hh, x: Math.min(Math.max(0, v.x), width - w), y: Math.min(Math.max(0, v.y), height - hh) };
    svg.setAttribute('viewBox', `${view.x} ${view.y} ${view.w} ${view.h}`);
  };
  const zoomBy = (f, cx = view.x + view.w / 2, cy = view.y + view.h / 2) => {
    setView({ x: cx - (cx - view.x) * f, y: cy - (cy - view.y) * f, w: view.w * f });
  };
  const toMap = (e) => {
    const r = svg.getBoundingClientRect();
    return [view.x + ((e.clientX - r.left) / r.width) * view.w, view.y + ((e.clientY - r.top) / r.height) * view.h];
  };

  if (zoom) {
    box.append(h('div', { class: 'map-zoom' },
      h('button', { type: 'button', title: 'Zoom in', 'aria-label': 'Zoom in', onclick: () => zoomBy(0.7) }, '+'),
      h('button', { type: 'button', title: 'Zoom out', 'aria-label': 'Zoom out', onclick: () => zoomBy(1 / 0.7) }, '−'),
      h('button', { type: 'button', title: 'Whole map', 'aria-label': 'Show the whole map', onclick: () => setView({ x: 0, y: 0, w: width }) }, '⤢')));
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const [cx, cy] = toMap(e);
      zoomBy(e.deltaY < 0 ? 0.8 : 1.25, cx, cy);
    }, { passive: false });
  }

  let drag = null;
  svg.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, view: { ...view }, moved: false };
  });
  svg.addEventListener('pointermove', (e) => {
    if (drag && zoom) {
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) > 4) { drag.moved = true; svg.setPointerCapture(e.pointerId); svg.classList.add('is-drag'); }
      if (drag.moved) {
        const r = svg.getBoundingClientRect();
        setView({ ...drag.view, x: drag.view.x - (dx / r.width) * drag.view.w, y: drag.view.y - (dy / r.height) * drag.view.h });
        tip.hidden = true;
        return;
      }
    }
    const id = e.target.dataset && e.target.dataset.id;
    if (!id || !tooltip) { tip.hidden = true; return; }
    const content = tooltip(id, e.target);
    if (!content) { tip.hidden = true; return; }
    fill(tip, content);
    tip.hidden = false;
    const r = box.getBoundingClientRect();
    const x = e.clientX - r.left + 14;
    const y = e.clientY - r.top + 14;
    tip.style.left = `${Math.min(x, r.width - tip.offsetWidth - 6)}px`;
    tip.style.top = `${y + tip.offsetHeight > r.height ? y - tip.offsetHeight - 24 : y}px`;
  });
  const end = (e) => {
    if (drag && !drag.moved && e.type === 'pointerup') {
      const id = e.target.dataset && e.target.dataset.id;
      if (id && onPick) onPick(id);
    }
    drag = null;
    svg.classList.remove('is-drag');
  };
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);
  svg.addEventListener('pointerleave', () => { tip.hidden = true; });

  return {
    el: box,
    // cls(id) → 'q0'…'q4', 'd0'…'d4' or 'nd'
    paint(cls) {
      for (const [id, list] of byId) {
        const c = cls(id) || 'nd';
        for (const { el } of list) el.setAttribute('class', `shape ${c}${el.classList.contains('is-picked') ? ' is-picked' : ''}`);
      }
    },
    // One id or several (a whole region); the picked shapes are drawn last so their outline shows.
    pick(ids) {
      for (const list of byId.values()) for (const { el } of list) el.classList.remove('is-picked');
      for (const id of [].concat(ids || [])) for (const { el } of byId.get(id) || []) { el.classList.add('is-picked'); el.parentNode.append(el); }
    },
    // Small markers (for example where a plan is), by id.
    pins(ids) {
      fill(pins, ids.flatMap((id) => (byId.get(id) || []).slice(0, 1).map(({ it }) => (it.lab ? s('circle', { class: 'pin', cx: it.lab[0], cy: it.lab[1], r: zoom ? 3.2 : 6 }) : null))));
    },
    zoomTo(id) {
      const list = byId.get(id);
      if (!zoom || !list) return;
      const b = list[0].it.box;
      const w = Math.max((b[2] - b[0]) * 3, width / 10);
      setView({ x: (b[0] + b[2]) / 2 - w / 2, y: (b[1] + b[3]) / 2 - ((w / width) * height) / 2, w });
    },
  };
}

// Five classes by quantile (equal numbers of places per class); returns breaks and a classifier.
export function quantiles(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return { breaks: [], cls: () => null };
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  const breaks = [q(0.2), q(0.4), q(0.6), q(0.8)];
  return {
    breaks,
    min: v[0],
    max: v[v.length - 1],
    cls: (x) => (Number.isFinite(x) ? `q${breaks.filter((b) => x >= b).length}` : null),
  };
}

// Mood from −1 (all negative) to +1 (all positive), with a neutral middle.
export function diverging(x) {
  if (!Number.isFinite(x)) return null;
  return x <= -0.5 ? 'd0' : x < -0.15 ? 'd1' : x <= 0.15 ? 'd2' : x < 0.5 ? 'd3' : 'd4';
}

export function legend({ title, kind, labels, noData = 'No data' }) {
  const prefix = kind === 'div' ? 'd' : 'q';
  return h('div', { class: 'scale' },
    h('span', { class: 'scale-title' }, title),
    h('span', { class: 'scale-steps' }, labels.map((text, i) => h('span', {}, h('i', { class: `${prefix}${i}b` }), text))),
    noData ? h('span', { class: 'scale-nd' }, h('i'), noData) : null);
}
