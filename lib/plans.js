'use strict';
// Plans (type: plan) and the owner's profile (type: profile): steps with who,
// where, cost and time; money needed; the owner's level in each skill a
// business needs. Also the one write the dashboard makes: ticking a plan step.

const fs = require('fs');
const path = require('path');

const LEVELS = { none: 0, beginner: 1, competent: 2, pro: 3 };
const UNKNOWN = /^(unknown|nav zināms|\?|—|-)?$/i;

const linkName = (s) => {
  const m = /\[\[([^\]|#\n]+)/.exec(String(s));
  return m ? m[1].trim() : String(s).trim();
};
const plain = (s) => String(s)
  .replace(/\[\[([^\]|\n]+)\\?\|([^\]\n]+)\]\]/g, '$2')
  .replace(/\[\[([^\]\n]+)\]\]/g, '$1')
  .replace(/\*\*([^*]+)\*\*/g, '$1')
  .replace(/`([^`]+)`/g, '$1')
  .trim();

// Splits a table row on "|" that is neither escaped nor inside [[...]].
function cells(line) {
  const out = [];
  let cur = '';
  let depth = 0;
  const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '[' && s[i + 1] === '[') { depth++; cur += '[['; i++; continue; }
    if (ch === ']' && s[i + 1] === ']') { depth = Math.max(0, depth - 1); cur += ']]'; i++; continue; }
    if (ch === '\\' && s[i + 1] === '|') { cur += '\\|'; i++; continue; }
    if (ch === '|' && !depth) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function table(text) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => /^\s*\|/.test(l));
  if (lines.length < 2) return { head: [], rows: [] };
  const head = cells(lines[0]).map((h) => h.toLowerCase());
  const rows = lines.slice(1).filter((l) => !/^\s*\|?\s*:?-{2,}/.test(l)).map(cells);
  return { head, rows };
}

// "120", "€1 200", "120–200 EUR", "~50" → { low, high }; anything else → null.
function money(s) {
  // "1,000" and "2,500.50" use a comma for thousands; "12,50" uses it for cents.
  const t = String(s || '').replace(/(\d),(?=\d{3}(?!\d))/g, '$1').replace(/(\d)[\s ](?=\d{3}\b)/g, '$1').replace(/(\d),(\d{1,2})\b/g, '$1.$2');
  const nums = (t.match(/\d+(?:\.\d+)?/g) || []).map(Number);
  if (!nums.length) return null;
  const range = nums.length >= 2 && /\d\s*(–|-|to|līdz)\s*[€]?\s*\d/i.test(t);
  return range ? { low: nums[0], high: nums[1] } : { low: nums[0], high: nums[0] };
}

const add = (a, b) => (b ? { low: a.low + b.low, high: a.high + b.high } : a);

function col(head, ...names) {
  return head.findIndex((h) => names.some((n) => h === n || h.startsWith(n)));
}

function bullets(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*[-*]\s*([^:]{2,60}):\s*(.*)$/.exec(line);
    if (m) out[m[1].trim().toLowerCase()] = plain(m[2]);
  }
  return out;
}
const known = (v) => (v && !/^Unknown/i.test(v) ? v : null);
const findBullet = (obj, re) => {
  const k = Object.keys(obj).find((key) => re.test(key));
  return k ? known(obj[k]) : null;
};

const sectionOf = (note) => (name) => {
  const s = note.sections.find((x) => x.name.toLowerCase().startsWith(name));
  return s ? s.text : '';
};

// A Budget table (Item | One-off (EUR) | Monthly (EUR) | Source), as plans and
// start-cost estimates write it: its rows and their totals.
function parseBudget(text) {
  const bt = table(text);
  const bh = bt.head;
  const bx = { item: col(bh, 'item', 'what'), once: col(bh, 'one-off', 'one off', 'once', 'start'), monthly: col(bh, 'monthly', 'month'), source: col(bh, 'source') };
  const budget = bt.rows.map((r) => ({
    item: plain(r[bx.item] || ''),
    once: bx.once >= 0 ? money(r[bx.once]) : null,
    monthly: bx.monthly >= 0 ? money(r[bx.monthly]) : null,
    // The cells as written, so "?" shows in the column it was put in.
    onceText: bx.once >= 0 ? plain(r[bx.once] || '') : '',
    monthlyText: bx.monthly >= 0 ? plain(r[bx.monthly] || '') : '',
    source: plain(bx.source >= 0 ? r[bx.source] || '' : ''),
  })).filter((b) => b.item);
  const zero = { low: 0, high: 0 };
  return {
    budget,
    once: budget.reduce((t, b) => add(t, b.once), zero),
    monthly: budget.reduce((t, b) => add(t, b.monthly), zero),
    unknown: budget.filter((b) => !b.once && !b.monthly).length,
  };
}

// Start money = one-off costs plus three months of running costs.
const startMoney = (once, monthly) => ({ low: once.low + 3 * monthly.low, high: once.high + 3 * monthly.high });

// A business's start-cost estimate: the doc "<Business> - Start Costs" with a
// Budget table in the plan format. Vault OS shows it until a plan has a budget.
function parseEstimate(note) {
  const b = parseBudget(sectionOf(note)('budget'));
  if (!b.budget.length) return null;
  return {
    name: note.name,
    path: note.path,
    business: note.business,
    updated: note.updated,
    confidence: note.confidence || '',
    summary: note.summary,
    budget: b.budget,
    totals: { once: b.once, monthly: b.monthly, startNeeded: startMoney(b.once, b.monthly), unknownCosts: b.unknown },
  };
}

function parsePlan(note) {
  const sec = sectionOf(note);
  const st = table(sec('steps'));
  const h = st.head;
  const ix = { n: col(h, '#', 'no'), step: col(h, 'step', 'what'), who: col(h, 'who'), where: col(h, 'where'), cost: col(h, 'cost'), time: col(h, 'time', 'when'), done: col(h, 'done') };
  const steps = st.rows.map((r, i) => {
    const get = (k) => (ix[k] >= 0 ? r[ix[k]] || '' : '');
    const doneCell = get('done');
    return {
      n: Number(get('n')) || i + 1,
      step: plain(get('step')),
      who: plain(get('who')),
      where: plain(get('where')),
      costText: plain(get('cost')),
      cost: money(get('cost')),
      time: plain(get('time')),
      done: /\[[xX]\]|^(done|yes|jā|✓|✔)$/i.test(doneCell.trim()),
    };
  }).filter((s) => s.step);
  const { budget, once: budgetOnce, monthly, unknown } = parseBudget(sec('budget'));

  const zero = { low: 0, high: 0 };
  const stepsCost = steps.reduce((t, s) => add(t, s.cost), zero);
  const once = budget.length ? budgetOnce : stepsCost;
  const unknownCosts = steps.filter((s) => !s.cost).length + unknown;
  const done = steps.filter((s) => s.done).length;
  return {
    name: note.name,
    path: note.path,
    status: note.status,
    summary: note.summary,
    business: note.business,
    place: note.place || '',
    updated: note.updated,
    goal: plain(sec('goal')).split(/\r?\n/)[0] || '',
    endsWhen: plain(sec('ends when')),
    steps,
    budget,
    totals: {
      steps: stepsCost,
      once,
      monthly,
      startNeeded: startMoney(once, monthly),
      unknownCosts,
    },
    progress: { done, total: steps.length },
    next: steps.find((s) => !s.done) || null,
  };
}

function parseOwner(note) {
  if (!note) return null;
  const sec = (name) => {
    const s = note.sections.find((x) => x.name.toLowerCase().startsWith(name));
    return s ? s.text : '';
  };
  const about = bullets(sec('about'));
  const mt = bullets(sec('money'));
  const sk = table(sec('skills'));
  const ix = { skill: col(sk.head, 'skill'), level: col(sk.head, 'level'), evidence: col(sk.head, 'evidence') };
  const skills = sk.rows.map((r) => {
    const raw = plain(r[ix.level] || '').toLowerCase();
    const level = Object.keys(LEVELS).find((l) => raw.startsWith(l)) || 'unknown';
    return { name: linkName(r[ix.skill] || ''), level, evidence: plain(ix.evidence >= 0 ? r[ix.evidence] || '' : '') };
  }).filter((s) => s.name);
  const num = (v) => { const m = money(v); return m ? m.low : null; };
  return {
    name: note.name,
    path: note.path,
    updated: note.updated,
    location: findBullet(about, /location|where/),
    languages: findBullet(about, /language/),
    experience: findBullet(about, /experience/),
    money: num(findBullet(mt, /money available|money to start|savings/)),
    monthly: num(findBullet(mt, /monthly/)),
    hours: num(findBullet(mt, /hours/)),
    skills,
    filled: [findBullet(about, /location|where/), findBullet(mt, /money available|money to start|savings/), findBullet(mt, /hours/)].filter(Boolean).length
      + skills.filter((s) => s.level !== 'unknown').length,
  };
}

function readiness(businesses, notes, plans, owner, estimates = []) {
  return businesses.map((b) => {
    const required = notes.filter((n) => n.type === 'skill' && n.business.includes(b.name)).map((n) => n.name);
    const skills = required.map((name) => {
      const s = owner && owner.skills.find((x) => x.name.toLowerCase() === name.toLowerCase());
      const level = s ? s.level : 'unknown';
      return { name, level, score: level in LEVELS ? LEVELS[level] : null };
    });
    const knownSkills = skills.filter((s) => s.score != null);
    const mine = plans.filter((p) => p.business.includes(b.name));
    const order = { 'in-progress': 0, agreed: 1, proposed: 2, done: 3, dropped: 4 };
    mine.sort((x, y) => (order[x.status] ?? 9) - (order[y.status] ?? 9));
    const plan = mine[0] || null;
    // Money needed: from the plan when it has costs, otherwise from the
    // business's start-cost estimate, otherwise unknown.
    const planCosts = plan && (plan.budget.length || plan.steps.some((s) => s.cost));
    const estimate = estimates.find((e) => e.business.includes(b.name)) || null;
    const needed = planCosts ? plan.totals.startNeeded : estimate ? estimate.totals.startNeeded : null;
    return {
      business: b.name,
      skills,
      skillsKnown: knownSkills.length,
      skillsReady: knownSkills.filter((s) => s.score >= 2).length,
      skillsScore: knownSkills.length ? knownSkills.reduce((t, s) => t + s.score, 0) / (3 * knownSkills.length) : null,
      money: {
        available: owner ? owner.money : null,
        needed,
        basis: planCosts ? 'plan' : estimate ? 'estimate' : null,
        estimate: estimate ? estimate.name : null,
      },
      hours: owner ? owner.hours : null,
      plan: plan ? { name: plan.name, status: plan.status, place: plan.place, ...plan.progress, next: plan.next && plan.next.step } : null,
      plans: mine.map((p) => p.name),
    };
  });
}

function analyze(notes, businesses) {
  const plans = notes.filter((n) => n.type === 'plan').map(parsePlan);
  const owner = parseOwner(notes.find((n) => n.type === 'profile'));
  const estimates = notes.filter((n) => n.type === 'doc' && /\s-\s*start costs$/i.test(n.name)).map(parseEstimate).filter(Boolean);
  return { plans, owner, estimates, readiness: readiness(businesses, notes, plans, owner, estimates) };
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// Where each cell of a table row sits in the line: [start, end) between its pipes,
// splitting as cells() does (not on "\|", not inside [[...]]).
function cellSpans(line) {
  const pipes = [];
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '[' && line[i + 1] === '[') { depth++; i++; continue; }
    if (ch === ']' && line[i + 1] === ']') { depth = Math.max(0, depth - 1); i++; continue; }
    if (ch === '\\' && line[i + 1] === '|') { i++; continue; }
    if (ch === '|' && !depth) pipes.push(i);
  }
  const end = line.replace(/\s+$/, '').length;
  const spans = [];
  for (let k = 0; k < pipes.length; k++) {
    const a = pipes[k] + 1;
    if (k + 1 === pipes.length && a >= end) break; // the closing pipe
    spans.push([a, k + 1 < pipes.length ? pipes[k + 1] : end]);
  }
  return spans;
}

const isDone = (cell) => /\[[xX]\]|^(done|yes|jā|✓|✔)$/i.test(String(cell).trim());

// Ticks or unticks one step of a plan note. Touches only that cell's text and the
// "updated" date in the frontmatter; the rest of the note stays byte for byte.
function toggleStep(vaultDir, relPath, n, done) {
  const file = path.resolve(vaultDir, String(relPath));
  if (!file.startsWith(path.resolve(vaultDir) + path.sep) || !/\.md$/i.test(file) || file.split(path.sep).some((p) => p.startsWith('.'))) {
    throw new Error('That is not a note in this vault.');
  }
  const text = fs.readFileSync(file, 'utf8');
  const fm = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const { parseFrontmatter } = require('./vault');
  const data = fm ? parseFrontmatter(text).data : null;
  if (!data || String(data.type).trim() !== 'plan') throw new Error('That note is not a plan.');
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^##\s+Steps\b/i.test(l));
  if (start < 0) throw new Error('The plan has no Steps section.');
  let head = null;
  let changed = false;
  for (let i = start + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) {
    if (!/^\s*\|/.test(lines[i])) continue;
    const c = cells(lines[i]);
    if (!head) { head = c.map((x) => x.toLowerCase()); continue; }
    if (/^:?-{2,}/.test(c[0])) continue;
    const ni = col(head, '#', 'no');
    const di = col(head, 'done');
    if (di < 0) throw new Error('The Steps table has no Done column.');
    if (String(Number(c[ni >= 0 ? ni : 0])) !== String(n)) continue;
    if (isDone(c[di] || '') === Boolean(done)) return; // already so: nothing to write
    const mark = done ? '[x]' : '[ ]';
    const span = cellSpans(lines[i])[di];
    if (span && lines[i].slice(span[0], span[1]).trim() === (c[di] || '')) {
      // Only the cell's text changes; its padding and every other cell stay as written.
      const seg = lines[i].slice(span[0], span[1]);
      const cell = seg.trim()
        ? `${/^\s*/.exec(seg)[0] || ' '}${mark}${/\s*$/.exec(seg)[0] || ' '}`
        : ` ${mark}${' '.repeat(Math.max(1, seg.length - mark.length - 1))}`; // an empty cell keeps its width
      lines[i] = `${lines[i].slice(0, span[0])}${cell}${lines[i].slice(span[1])}`;
    } else {
      c[di] = mark;
      lines[i] = `| ${c.join(' | ')} |${lines[i].endsWith('\r') ? '\r' : ''}`;
    }
    changed = true;
    break;
  }
  if (!changed) throw new Error(`Step ${n} was not found.`);
  let out = lines.join('\n');
  // "updated" in the frontmatter only, never a line of the same shape in the body.
  out = out.replace(/^(﻿?---\r?\n)([\s\S]*?)(\r?\n---)/, (all, a, body, b) => `${a}${body.replace(/^(updated:\s*)\d{4}-\d{2}-\d{2}/m, `$1${today()}`)}${b}`);
  fs.writeFileSync(file, out);
}

module.exports = { analyze, toggleStep, parsePlan, money };
