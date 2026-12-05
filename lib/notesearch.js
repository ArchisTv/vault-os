'use strict';
// Finds the parts of the vault's notes that answer a question, for the local AI's
// "ask your notes" chat. Read-only: notes are read, never written. Each note is cut
// into its sections (## headings); sections are ranked by the question's words,
// weighted by how rare each word is in the vault (BM25). Latvian and English both
// work, since words are compared without diacritics and cut to their first six letters.

const fs = require('fs');
const path = require('path');

const STOP = new Set('the and for with that this from have will been were they their about into what when where which who how why are was has had not but can you your our its also than then there here does did should would could kas ka par un ar no uz ir vai lai kā kur kad kāpēc cik ko'.split(' '));

function terms(text) {
  const out = [];
  for (const raw of String(text).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 3 || STOP.has(raw)) continue;
    out.push(raw.length > 6 ? raw.slice(0, 6) : raw);
  }
  return out;
}

class NoteSearch {
  constructor({ vaultDir }) {
    this.vaultDir = vaultDir;
    this.cache = new Map(); // path → { mtime, chunks }
  }

  chunksOf(rel) {
    const file = path.join(this.vaultDir, rel);
    let st;
    try { st = fs.statSync(file); } catch { return []; }
    const c = this.cache.get(rel);
    if (c && c.mtime === st.mtimeMs) return c.chunks;
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
    const name = path.basename(rel, '.md');
    const body = text.replace(/^---[\s\S]*?\n---\s*\n/, '');
    const fm = (/^---([\s\S]*?)\n---/.exec(text) || [])[1] || '';
    const summary = (/^summary:\s*(.+)$/m.exec(fm) || [])[1] || '';
    const chunks = [];
    for (const part of body.split(/\n(?=## )/)) {
      const heading = (/^##\s+(.+)/.exec(part) || [])[1] || '';
      const t = part.replace(/^#\s+.+\n/, '').trim();
      if (t.length < 40) continue;
      // Long sections are cut into pieces of about 1,200 characters.
      for (let i = 0; i < t.length; i += 1200) {
        const piece = t.slice(i, i + 1400);
        chunks.push({ note: name, path: rel, heading, summary, text: piece, terms: terms(`${name} ${heading} ${piece}`) });
      }
    }
    this.cache.set(rel, { mtime: st.mtimeMs, chunks });
    if (this.cache.size > 2000) this.cache.delete(this.cache.keys().next().value);
    return chunks;
  }

  // The best sections for a question: [{ note, heading, text, score }], at most `k`, within `maxChars`.
  search(question, paths, { k = 5, maxChars = 6000 } = {}) {
    const q = [...new Set(terms(question))];
    if (!q.length) return [];
    const all = paths.filter((p) => /\.md$/i.test(p) && !/^11_LOG\//.test(p)).flatMap((p) => this.chunksOf(p));
    if (!all.length) return [];
    const df = new Map();
    for (const c of all) for (const t of new Set(c.terms)) df.set(t, (df.get(t) || 0) + 1);
    const avg = all.reduce((t, c) => t + c.terms.length, 0) / all.length;
    const N = all.length;
    const scored = all.map((c) => {
      const tf = new Map();
      for (const t of c.terms) tf.set(t, (tf.get(t) || 0) + 1);
      let s = 0;
      for (const t of q) {
        const f = tf.get(t);
        if (!f) continue;
        const idf = Math.log(1 + (N - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5));
        s += idf * ((f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (c.terms.length / avg))));
      }
      return { c, s };
    }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
    const out = [];
    let chars = 0;
    for (const { c, s } of scored) {
      if (out.length >= k || chars + c.text.length > maxChars) break;
      out.push({ note: c.note, path: c.path, heading: c.heading, summary: c.summary, text: c.text, score: Math.round(s * 100) / 100 });
      chars += c.text.length;
    }
    return out;
  }
}

module.exports = { NoteSearch, terms };
