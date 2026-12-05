// Presentations: the slide decks the advisor and the idea explorer write
// (notes of type "presentation", slides separated by "---"). Pick one on the
// left; the arrow keys, the buttons or a click move through the slides; Full
// screen shows the slide alone.

import { h, fill, getJson, noteLink, timeAgo } from '../util.js';
import { render, slides } from '../md.js';

const KEY = 'vaultos.presentations';
const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } })();

export function mountPresentations(body, ctx, params = {}) {
  const ui = { name: params.select || saved.name || null, deck: null, n: 0, error: '' };
  const remember = () => { try { localStorage.setItem(KEY, JSON.stringify({ name: ui.name })); } catch { /* not kept */ } };
  const list = h('nav', { class: 'pres-list', 'aria-label': 'Presentations' });
  const stage = h('section', { class: 'pres-stage', tabindex: '0', 'aria-roledescription': 'slide viewer' });
  fill(body, h('div', { class: 'pres-view' }, list, stage));

  const decks = () => {
    const m = ctx.store.get('vault');
    return m ? m.notes.filter((n) => n.type === 'presentation').sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')) || a.name.localeCompare(b.name)) : [];
  };

  function drawList() {
    const m = ctx.store.get('vault');
    if (!m) { fill(list, h('p', { class: 'empty' }, 'Reading the vault…')); return; }
    const all = decks();
    fill(list, all.length
      ? h('ol', { class: 'pres-items' }, all.map((d) => h('li', { class: ui.name === d.name ? 'is-on' : null },
        h('button', { type: 'button', onclick: () => open(d.name) },
          h('b', {}, d.name), d.summary ? h('span', {}, d.summary) : null, h('small', {}, d.updated ? `updated ${d.updated}` : '')))))
      : h('div', { class: 'empty-state' },
        h('h3', {}, 'No presentations yet'),
        h('p', { class: 'quiet' }, 'Ask the advisor for ideas for a place or a business, or press Explore an idea in the Advisor window. Each time, a presentation explaining what to do, when and how to grow it appears here.'),
        h('button', { type: 'button', class: 'btn btn--primary', onclick: () => ctx.open('advisor', {}) }, 'Open the advisor')));
  }

  function wikilink(name, shown) {
    const m = ctx.store.get('vault');
    return m ? noteLink(m, name, shown) : h('span', { class: 'wl' }, shown);
  }

  function drawStage() {
    if (!ui.name) { fill(stage, h('p', { class: 'empty' }, 'Pick a presentation.')); return; }
    if (ui.error) { fill(stage, h('p', { class: 'err' }, ui.error)); return; }
    if (!ui.deck) { fill(stage, h('p', { class: 'empty' }, 'Opening…')); return; }
    const total = ui.deck.length;
    ui.n = Math.max(0, Math.min(total - 1, ui.n));
    const m = ctx.store.get('vault');
    const slide = h('article', { class: 'slide', 'aria-label': `Slide ${ui.n + 1} of ${total}`, onclick: (e) => { if (!e.target.closest('a,button')) go(1); } },
      h('div', { class: 'slide-in' }, render(ui.deck[ui.n], { wikilink })));
    fill(stage,
      slide,
      h('div', { class: 'pres-bar' },
        h('button', { type: 'button', class: 'btn', disabled: ui.n === 0, onclick: () => go(-1), 'aria-label': 'Previous slide' }, '‹ Back'),
        h('span', { class: 'pres-count' }, `${ui.n + 1} / ${total}`),
        h('button', { type: 'button', class: 'btn btn--primary', disabled: ui.n === total - 1, onclick: () => go(1), 'aria-label': 'Next slide' }, 'Next ›'),
        h('span', { class: 'spacer' }),
        m ? noteLink(m, ui.name, 'Open in Obsidian') : null,
        h('button', {
          type: 'button', class: 'btn',
          onclick: () => {
            if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
            // The whole stage goes full screen, so moving to the next slide keeps it there.
            (stage.requestFullscreen ? stage.requestFullscreen() : Promise.reject()).then(() => stage.focus()).catch(() => {});
          },
        }, document.fullscreenElement ? 'Exit full screen' : 'Full screen')));
  }

  function go(d) {
    if (!ui.deck) return;
    const n = Math.max(0, Math.min(ui.deck.length - 1, ui.n + d));
    if (n !== ui.n) { ui.n = n; drawStage(); }
  }

  async function open(name) {
    ui.name = name;
    ui.deck = null;
    ui.n = 0;
    ui.error = '';
    remember();
    drawList();
    drawStage();
    if (!ctx.store.get('vault')) return; // opened again when the vault has loaded
    const note = decks().find((d) => d.name === name);
    if (!note) { ui.error = 'This presentation is no longer in the vault.'; drawStage(); return; }
    try {
      const v = await getJson(`/api/note?path=${encodeURIComponent(note.path)}`);
      if (ui.name === name) { ui.deck = slides(v.text); drawStage(); stage.focus(); }
    } catch (e) {
      ui.error = e.message;
      drawStage();
    }
  }

  stage.addEventListener('keydown', (e) => {
    if (['ArrowRight', 'PageDown', ' '].includes(e.key)) { e.preventDefault(); go(1); }
    else if (['ArrowLeft', 'PageUp'].includes(e.key)) { e.preventDefault(); go(-1); }
    else if (e.key === 'Home') { ui.n = 0; drawStage(); }
    else if (e.key === 'End' && ui.deck) { ui.n = ui.deck.length - 1; drawStage(); }
  });
  const onFull = () => drawStage();
  document.addEventListener('fullscreenchange', onFull);

  const off = ctx.store.on('vault', () => { drawList(); if (ui.name && !ui.deck && !ui.error) open(ui.name); });
  ctx.store.ensure('vault');
  drawList();
  if (ui.name) open(ui.name); else drawStage();
  return {
    params(p) { if (p.select) open(p.select); },
    unmount() { off(); document.removeEventListener('fullscreenchange', onFull); },
  };
}
