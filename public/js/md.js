// A small, safe Markdown renderer for notes and slides: headings, paragraphs,
// lists, tables, quotes and callouts, code, bold, italics, links and
// [[wikilinks]]. It builds DOM nodes and sets text as text — never innerHTML —
// so nothing in a note can inject markup.

import { h, safeHref } from './util.js';

// Inline: **bold**, *italic* / _italic_, `code`, [text](https://…), [[Note|shown]].
const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\[\[[^\]]+\]\]|\[[^\]]+\]\([^)\s]+\)|\*[^*\s][^*]*\*|_[^_\s][^_]*_)/g;

export function inline(text, opts = {}) {
  const out = [];
  let last = 0;
  for (const m of String(text).matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    if (t.startsWith('**')) out.push(h('strong', {}, inline(t.slice(2, -2), opts)));
    else if (t.startsWith('`')) out.push(h('code', {}, t.slice(1, -1)));
    else if (t.startsWith('[[')) {
      const [target, shown] = t.slice(2, -2).split('|');
      const name = target.split('#')[0].trim();
      out.push(opts.wikilink ? opts.wikilink(name, (shown || target).trim()) : h('span', { class: 'wl' }, (shown || target).trim()));
    } else if (t.startsWith('[')) {
      const mm = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(t);
      const href = mm && safeHref(mm[2]);
      out.push(href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, inline(mm[1], opts)) : (mm ? mm[1] : t));
    } else out.push(h('em', {}, inline(t.slice(1, -1), opts)));
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|(?![^[]*\]\])/).map((c) => c.trim());

export function render(md, opts = {}) {
  const lines = String(md).replace(/\r/g, '').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    // Code fence.
    if (/^```/.test(line)) {
      const buf = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++;
      out.push(h('pre', {}, h('code', {}, buf.join('\n'))));
      continue;
    }
    // Heading.
    const hm = /^(#{1,4})\s+(.*)$/.exec(line);
    if (hm) { out.push(h(`h${hm[1].length}`, {}, inline(hm[2], opts))); i++; continue; }
    // Table: a header row and a separator row.
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push(h('table', {},
        h('thead', {}, h('tr', {}, head.map((c) => h('th', {}, inline(c, opts))))),
        h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, inline(c, opts))))))));
      continue;
    }
    // Quote or callout ("> [!warning] Title").
    if (/^>/.test(line)) {
      const buf = [];
      while (i < lines.length && /^>/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''));
      const cm = /^\[!(\w+)\][-+]?\s*(.*)$/.exec(buf[0] || '');
      if (cm) out.push(h('aside', { class: `callout callout--${cm[1].toLowerCase()}` }, cm[2] ? h('b', {}, inline(cm[2], opts)) : null, render(buf.slice(1).join('\n'), opts)));
      else out.push(h('blockquote', {}, render(buf.join('\n'), opts)));
      continue;
    }
    // Lists (flat; a numbered list keeps its numbers).
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) {
        const text = lines[i].replace(/^\s*([-*+]|\d+[.)])\s+/, '');
        const box = /^\[( |x|X)\]\s+/.exec(text);
        items.push(h('li', box ? { class: 'task', 'data-done': String(box[1] !== ' ') } : {}, box ? [box[1] !== ' ' ? '☑ ' : '☐ ', inline(text.slice(box[0].length), opts)] : inline(text, opts)));
        i++;
      }
      out.push(h(ordered ? 'ol' : 'ul', {}, items));
      continue;
    }
    // Paragraph: lines until a blank line or another block starts.
    const buf = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|>|\s*([-*+]|\d+[.)])\s+)/.test(lines[i]) && !(/^\s*\|/.test(lines[i]) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1]))) buf.push(lines[i++].trim());
    out.push(h('p', {}, inline(buf.join(' '), opts)));
  }
  return out;
}

// A note's text without its frontmatter.
export function body(text) {
  const m = /^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return m ? text.slice(m[0].length) : text;
}

// Slides: the parts between lines that hold only "---".
export function slides(text) {
  return body(text).replace(/\r/g, '').split(/\n-{3,}[ \t]*\n/).map((s) => s.trim()).filter(Boolean);
}
