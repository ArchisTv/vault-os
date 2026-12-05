// Helpers shared by every window. Text from notes and feeds is always set as
// text, never as HTML, so a headline can't inject markup into the page.

export const token = document.querySelector('meta[name="vault-token"]')?.content || '';

const SVG_NS = 'http://www.w3.org/2000/svg';

function build(el, attrs, kids) {
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export const h = (tag, attrs, ...kids) => build(document.createElement(tag), attrs, kids);
export const s = (tag, attrs, ...kids) => build(document.createElementNS(SVG_NS, tag), attrs, kids);

// replaceChildren() would print arrays and nulls as text; this flattens and skips them.
export function fill(el, ...kids) {
  el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
  return el;
}

export function timeAgo(ms) {
  if (!ms) return '';
  const sec = Math.max(0, Date.now() - ms) / 1000;
  if (sec < 45) return 'just now';
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  if (sec < 86400) return `${Math.round(sec / 3600)} h ago`;
  const days = Math.round(sec / 86400);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

export const safeHref = (url) => (/^https?:\/\//i.test(String(url || '')) ? url : null);

export function obsidianUrl(vault, path) {
  return `obsidian://open?vault=${encodeURIComponent(vault)}&file=${encodeURIComponent(String(path).replace(/\.md$/i, ''))}`;
}

// A note name as a link that opens the note in Obsidian; plain text when the note doesn't exist.
export function noteLink(model, name, label) {
  const n = model.notes.find((x) => x.name.toLowerCase() === String(name).toLowerCase());
  if (!n) return h('span', {}, label || name);
  return h('a', { class: 'obs', href: obsidianUrl(model.vaultName, n.path), title: `Open “${n.name}” in Obsidian` }, label || n.name);
}

export const MATURITY = ['missing', 'started', 'written', 'verified'];

export function chipFor(note) {
  return h('span', { class: `chip chip--m${note.maturity}` }, note.status || MATURITY[note.maturity]);
}

export async function getJson(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`The server answered ${r.status} for ${url}`);
  return r.json();
}

export async function post(url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Vault-Token': token },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `The server answered ${r.status}`);
  return data;
}

export function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

// Numbers for people: thousands separated, one decimal where it helps.
const nf0 = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 1, minimumFractionDigits: 1 });
export const num = (n, digits = 0) => (n == null || !Number.isFinite(n) ? '—' : (digits ? nf1 : nf0).format(n));
export const eur = (n) => (n == null || !Number.isFinite(n) ? '—' : `€${nf0.format(n)}`);
export const range = (r) => (!r ? '—' : r.low === r.high ? eur(r.low) : `${eur(r.low)}–${eur(r.high)}`);
export const compact = (n) => {
  if (n == null || !Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e9) return `${nf1.format(n / 1e9)} bn`;
  if (a >= 1e6) return `${nf1.format(n / 1e6)} m`;
  if (a >= 1e4) return `${nf0.format(n / 1e3)}k`;
  return nf0.format(n);
};

// Reads a newline-delimited JSON stream (terminal and advisor answers).
export async function streamPost(url, body, onEvent) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Vault-Token': token },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `The server answered ${res.status}.`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const raw = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (raw) { try { onEvent(JSON.parse(raw)); } catch { /* skip a malformed line */ } }
    }
  }
}

// Bars against a reference: each row { label, v, ref } gets a filled bar for v
// and a tick at ref, on one shared scale. fmt(row) writes the number beside it.
export function cmpRows(rows, fmt) {
  const max = Math.max(1, ...rows.flatMap((r) => [r.v, r.ref].filter(Number.isFinite)));
  return h('ul', { class: 'cmp' }, rows.map((r) => h('li', {},
    h('span', {}, r.label),
    h('span', { class: 'v' }, fmt(r)),
    h('span', { class: 'track', 'aria-hidden': 'true' },
      h('span', { class: 'fill', style: `width:${Math.max(0, (r.v / max) * 100)}%` }),
      Number.isFinite(r.ref) ? h('span', { class: 'tick', style: `left:calc(${(r.ref / max) * 100}% - 1px)` }) : null))));
}
