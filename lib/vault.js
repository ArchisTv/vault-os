'use strict';
// Reads the vault's notes and builds what the dashboard shows: businesses and
// their gaps, coverage by note type, open work, finished work and link health.
// Read-only: nothing in this module writes to the vault.

const fs = require('fs');
const path = require('path');

// 1 = started, 2 = written, 3 = verified, proven or decided
const MATURITY = {
  stub: 1, idea: 1, 'to-read': 1, 'to-process': 1, fresh: 1,
  draft: 2, open: 2, reading: 2, tested: 2, applied: 2, validating: 2, stale: 2, paused: 2,
  solid: 3, proven: 3, verified: 3, decided: 3, reviewed: 3, read: 3, processed: 3,
  active: 3, solved: 3, accepted: 3,
};
const NOT_CONTENT = new Set(['hub', 'log', 'rules']);
const UNKNOWN = /Unknown\s*[—–-]\s*to research/i;
const EMPTY_LINE = /^(None recorded yet|No [^.]* yet)\.?$/i;

const asArray = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : [v]);

function linkTargets(s) {
  const out = [];
  const re = /\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g;
  let m;
  while ((m = re.exec(String(s)))) out.push(m[1].trim());
  return out;
}

// Markdown to display text: wikilinks become their names, code and bold marks go.
function plain(s) {
  return String(s)
    .replace(/\[\[([^\]|\n]+)\|([^\]\n]+)\]\]/g, '$2')
    .replace(/\[\[([^\]\n]+)\]\]/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .trim();
}

function listMarkdown(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listMarkdown(full, out);
    else if (e.isFile() && /\.md$/i.test(e.name)) out.push(full);
  }
  return out;
}

// Flow lists like ["[[A]]", "[[B]]"] or [a, b]: split on commas outside quotes and brackets.
function splitList(inner) {
  const items = [];
  let cur = '', quote = null, depth = 0;
  for (const ch of inner) {
    if (quote) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[') depth++;
    if (ch === ']') depth--;
    if (ch === ',' && depth === 0) { items.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());
  return items.filter(Boolean);
}

function parseValue(v) {
  v = v.trim();
  if (v.startsWith('[') && v.endsWith(']')) return splitList(v.slice(1, -1));
  if (v.length > 1 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) return v.slice(1, -1);
  return v;
}

function parseFrontmatter(text) {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { data: null, body: text };
  const data = {};
  let last = null;
  for (const line of m[1].split(/\r?\n/)) {
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && last) {
      if (!Array.isArray(data[last])) data[last] = [];
      data[last].push(parseValue(item[1]));
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) { last = kv[1]; data[last] = parseValue(kv[2]); }
  }
  return { data, body: text.slice(m[0].length) };
}

function sections(body) {
  const marks = [];
  const re = /^##\s+(.+?)\s*$/gm;
  let m;
  while ((m = re.exec(body))) marks.push({ name: m[1], start: m.index, end: re.lastIndex });
  return marks.map((s, i) => ({
    name: s.name,
    text: body.slice(s.end, i + 1 < marks.length ? marks[i + 1].start : body.length).trim(),
  }));
}

// known: filled in · partial: some lines still "Unknown — to research" · missing: absent, empty or all unknown
function partState(text) {
  if (text == null) return 'missing';
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('>') && !l.startsWith('#'));
  if (!lines.length) return 'missing';
  if (lines.every((l) => EMPTY_LINE.test(plain(l).replace(/^[-*]\s*/, '')))) return 'missing';
  const unknown = lines.filter((l) => UNKNOWN.test(l)).length;
  if (!unknown) return 'known';
  return unknown === lines.length ? 'missing' : 'partial';
}

function modelFields(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*[-*]\s*([A-Z][A-Za-z ]{1,30}):\s*(.+)$/.exec(line);
    if (!m) continue;
    const value = plain(m[2]);
    const state = /^Unknown/i.test(value) ? 'missing' : UNKNOWN.test(value) ? 'partial' : 'known';
    out.push({ name: m[1].trim(), value, state });
  }
  return out;
}

function questions(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (!m) continue;
    const q = m[1].trim();
    const answered = /\bAnswered\b/.test(q);
    const stillOpen = /Still open/i.test(q);
    out.push({
      text: plain(q.split(/\s+Answered\b/)[0]),
      note: answered ? plain(q.slice(q.search(/\bAnswered\b/))) : '',
      state: answered ? (stillOpen ? 'partial' : 'answered') : 'open',
    });
  }
  return out;
}

// "- Open loops:" followed by indented bullets, as written in Home and in the logs.
function openLoops(text) {
  const out = [];
  let inside = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    const head = /^\s*[-*]\s*Open loops\s*:\s*(.*)$/i.exec(line);
    if (head) { inside = true; if (head[1].trim() && !/^none\.?$/i.test(head[1].trim())) out.push(plain(head[1])); continue; }
    if (!inside) continue;
    const item = /^\s{2,}[-*]\s+(.+)$/.exec(line);
    if (item) out.push(plain(item[1]));
    else if (line.trim()) inside = false;
  }
  return out;
}

const field = (text, name) => {
  const m = new RegExp('^\\s*[-*]\\s*' + name + ':\\s*(.+)$', 'im').exec(String(text || ''));
  return m ? m[1].trim() : '';
};

function readNote(file, vaultDir) {
  const text = fs.readFileSync(file, 'utf8');
  const rel = path.relative(vaultDir, file).split(path.sep).join('/');
  const name = path.basename(file, path.extname(file));
  const { data, body } = parseFrontmatter(text);
  const fm = data || {};
  const clean = body.replace(/```[\s\S]*?```/g, '');
  const system = name === 'CLAUDE' && rel === 'CLAUDE.md';
  return {
    name,
    path: rel,
    system,
    type: system ? 'rules' : fm.type || 'note',
    status: typeof fm.status === 'string' ? fm.status : '',
    summary: typeof fm.summary === 'string' ? fm.summary : '',
    business: asArray(fm.business).flatMap(linkTargets),
    forAll: 'business' in fm && asArray(fm.business).length === 0,
    tags: asArray(fm.tags).map(String),
    sector: asArray(fm.sector).map(String),
    confidence: typeof fm.confidence === 'string' ? fm.confidence : '',
    updated: typeof fm.updated === 'string' ? fm.updated : '',
    place: typeof fm.place === 'string' ? (linkTargets(fm.place)[0] || fm.place).trim() : '',
    mtime: fs.statSync(file).mtimeMs,
    unknowns: (clean.match(new RegExp(UNKNOWN.source, 'gi')) || []).length,
    links: system ? [] : [...new Set(linkTargets(clean).concat(asArray(fm.business).flatMap(linkTargets)))],
    sections: sections(clean),
  };
}

const sectionText = (note, name) => {
  const s = note.sections.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return s ? s.text : null;
};

function maturity(n) {
  if (n.type === 'achievement') return 3;
  return MATURITY[n.status] || (n.status ? 1 : 0);
}

const brief = (n) => ({ name: n.name, path: n.path, type: n.type, status: n.status, maturity: maturity(n), summary: n.summary });

function buildModel(vaultDir, config) {
  const notes = [];
  const errors = [];
  for (const f of listMarkdown(vaultDir)) {
    try { notes.push(readNote(f, vaultDir)); } catch (e) { errors.push({ path: path.relative(vaultDir, f), error: e.message }); }
  }
  const byName = new Map(notes.map((n) => [n.name.toLowerCase(), n]));

  // Links, in both directions
  const dangling = [];
  for (const n of notes) { n.linksOut = new Set(); n.linksIn = new Set(); }
  for (const n of notes) {
    for (const t of n.links) {
      const target = byName.get(t.toLowerCase());
      if (!target) { dangling.push({ from: n.name, to: t }); continue; }
      if (target === n) continue;
      n.linksOut.add(target.name);
      target.linksIn.add(n.name);
    }
  }
  const isContent = (n) => !n.system && !NOT_CONTENT.has(n.type);
  const orphans = notes.filter((n) => !n.system && n.name !== 'Home' && n.linksIn.size === 0).map((n) => n.name);
  // CLAUDE.md §4: every link in a note's Connections needs a link back from the other note.
  const oneWay = [];
  for (const a of notes.filter(isContent)) {
    const conn = linkTargets(sectionText(a, 'Connections') || '').map((t) => byName.get(t.toLowerCase())).filter(Boolean).map((n) => n.name);
    for (const bName of new Set(conn)) {
      const b = byName.get(bName.toLowerCase());
      if (b && isContent(b) && !b.linksOut.has(a.name)) oneWay.push({ from: a.name, to: b.name });
    }
  }

  // Businesses
  const sectorsCfg = config.sectors || [];
  const coverageCfg = config.coverage || [];
  const businesses = notes.filter((n) => n.type === 'business').map((b) => {
    const parts = (config.businessParts || []).map((p) => ({ name: p, state: partState(sectionText(b, p)) }));
    const model = modelFields(sectionText(b, 'Model'));
    const items = [...parts.slice(0, 1), ...model, ...parts.slice(1)];
    const belongs = (n) => n.type !== 'business' && (n.business.includes(b.name) || n.forAll);
    const coverage = {};
    for (const col of coverageCfg) {
      coverage[col.id] = notes.filter((n) => col.types.includes(n.type) && belongs(n)).map(brief);
    }
    const tags = b.tags.map((t) => t.toLowerCase());
    const sectors = sectorsCfg
      .filter((s) => b.sector.map((x) => x.toLowerCase()).includes(s.id) || s.match.some((k) => tags.includes(k.toLowerCase())))
      .map((s) => s.id);
    return {
      name: b.name,
      path: b.path,
      status: b.status,
      summary: b.summary,
      tags: b.tags,
      sectors,
      items,
      progress: {
        known: items.filter((i) => i.state === 'known').length,
        partial: items.filter((i) => i.state === 'partial').length,
        missing: items.filter((i) => i.state === 'missing').length,
      },
      questions: questions(sectionText(b, 'Open questions')),
      coverage,
      people: {
        roles: coverage.roles || [],
        customer: model.find((f) => /^customer/i.test(f.name)) || { name: 'Customer', value: 'Not written yet', state: 'missing' },
      },
      unknowns: b.unknowns,
    };
  });

  const sectors = sectorsCfg.map((s) => ({
    id: s.id,
    label: s.label,
    businesses: businesses.filter((b) => b.sectors.includes(s.id)).map((b) => b.name),
  }));

  // Now, open loops and finished work
  const home = byName.get('home');
  const now = home ? sectionText(home, 'Now') : '';
  const logs = notes.filter((n) => n.type === 'log').sort((a, b) => b.name.localeCompare(a.name));
  const done = logs.flatMap((l) => l.sections.map((s) => ({
    date: l.name,
    topic: s.name,
    did: plain(field(s.text, 'Did')),
    created: linkTargets(field(s.text, 'Created')),
    path: l.path,
  })));

  const typeCounts = {};
  for (const n of notes) typeCounts[n.type] = (typeCounts[n.type] || 0) + 1;

  // Plans, start-cost estimates, the owner's profile, and how ready the owner
  // is for each business.
  const { plans, owner, estimates, readiness } = require('./plans').analyze(notes, businesses);

  return {
    generatedAt: Date.now(),
    vaultName: path.basename(vaultDir),
    paths: notes.map((n) => n.path),
    focus: plain(field(now, 'Focus')).replace(/^\p{Ll}/u, (c) => c.toUpperCase()),
    openLoops: openLoops(now),
    done,
    businesses,
    plans,
    estimates,
    owner,
    readiness,
    sectors,
    coverageColumns: coverageCfg.map((c) => ({ id: c.id, label: c.label })),
    notes: notes.filter((n) => !n.system).map((n) => ({
      ...brief(n),
      business: n.business,
      forAll: n.forAll,
      tags: n.tags,
      place: n.place,
      confidence: n.confidence,
      updated: n.updated,
      mtime: n.mtime,
      unknowns: n.unknowns,
      linksIn: n.linksIn.size,
      linksOut: n.linksOut.size,
    })),
    counts: {
      notes: notes.filter((n) => !n.system).length,
      types: typeCounts,
      unknowns: notes.reduce((s, n) => s + n.unknowns, 0),
      stubs: notes.filter((n) => n.status === 'stub').length,
    },
    health: { dangling, orphans, oneWay, errors },
  };
}

module.exports = { buildModel, parseFrontmatter, linkTargets, plain };
