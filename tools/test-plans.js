'use strict';
// Tests the one write Vault OS makes to notes (plans.toggleStep) and the money parser,
// on a throwaway vault in the temp folder — never on the real notes.
// Usage: node tools/test-plans.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { toggleStep, money, parsePlan } = require('../lib/plans');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vo-plans-'));
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const read = (rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
let n = 0;
const t = (name, fn) => { try { fn(); n++; console.log(`ok   ${name}`); } catch (e) { console.log(`FAIL ${name}: ${e.message}`); process.exitCode = 1; } };

const PLAN = (eol) => [
  '---', 'type: plan', 'summary: A test plan.', 'status: agreed', 'business: ["[[Shop X]]"]', 'created: 2026-01-01', 'updated: 2026-01-01', '---',
  '# Plan - Test', '', '## Goal', 'A goal.', '', '## Steps',
  '| #  | Step                         | Who   | Where | Cost (EUR) | Time  | Done |',
  '|----|------------------------------|-------|-------|------------|-------|------|',
  '| 1  | Buy [[Kärcher Puzzi\\|machine]] | Owner | Home  | 1,000      | 1 day | [ ]  |',
  '| 2  | Call \\| ask                  | Owner | Phone | ?          | 1 h   |      |',
  '', '## Notes', 'updated: 1999-09-09 stays as written in the body', '',
].join(eol);

for (const eol of ['\n', '\r\n']) {
  const tag = eol === '\n' ? 'LF' : 'CRLF';
  write('12_PLANS/Plan - Test.md', PLAN(eol));
  const before = read('12_PLANS/Plan - Test.md');
  t(`${tag}: tick step 1 changes only the Done cell and updated`, () => {
    toggleStep(dir, '12_PLANS/Plan - Test.md', 1, true);
    const after = read('12_PLANS/Plan - Test.md');
    const a = before.split(eol);
    const b = after.split(eol);
    assert.strictEqual(a.length, b.length);
    const diff = a.map((l, i) => (l === b[i] ? null : i)).filter((i) => i !== null);
    assert.deepStrictEqual(diff.map((i) => a[i].slice(0, 8)), ['updated:', '| 1  | B']);
    assert.ok(b[diff[1]].endsWith('| [x]  |'), b[diff[1]]);
    assert.strictEqual(b[diff[1]].replace('[x]', '[ ]'), a[diff[1]]);
    assert.ok(after.includes('updated: 1999-09-09 stays'), 'body line untouched');
  });
  t(`${tag}: ticking an already ticked step writes nothing`, () => {
    const s = read('12_PLANS/Plan - Test.md');
    fs.utimesSync(path.join(dir, '12_PLANS/Plan - Test.md'), new Date(0), new Date(0));
    toggleStep(dir, '12_PLANS/Plan - Test.md', 1, true);
    assert.strictEqual(read('12_PLANS/Plan - Test.md'), s);
    assert.strictEqual(fs.statSync(path.join(dir, '12_PLANS/Plan - Test.md')).mtimeMs, 0);
  });
  t(`${tag}: an empty Done cell gets [x] with padding`, () => {
    toggleStep(dir, '12_PLANS/Plan - Test.md', 2, true);
    const row = read('12_PLANS/Plan - Test.md').split(eol).find((l) => l.startsWith('| 2'));
    assert.ok(row.endsWith('| [x]  |'), `${row} (the cell keeps its width)`);
    assert.ok(row.includes('Call \\| ask'), 'escaped pipe kept');
  });
  t(`${tag}: unticking returns the row to [ ]`, () => {
    toggleStep(dir, '12_PLANS/Plan - Test.md', 1, false);
    const row = read('12_PLANS/Plan - Test.md').split(eol).find((l) => l.startsWith('| 1'));
    assert.ok(row.endsWith('| [ ]  |'), row);
  });
}

write('13_PRESENTATIONS/Deck.md', ['---', 'type: presentation', 'updated: 2026-01-01', '---', '# Deck', '', '---', '', 'type: plan', '', '## Steps', '| # | Step | Done |', '|---|---|---|', '| 1 | x | [ ] |', '', '---', ''].join('\n'));
t('a presentation with "type: plan" in its body is refused', () => assert.throws(() => toggleStep(dir, '13_PRESENTATIONS/Deck.md', 1, true), /not a plan/));
t('a path outside the vault is refused', () => assert.throws(() => toggleStep(dir, '../x/Plan - Y.md', 1, true), /not a note in this vault/));
t('a dot folder is refused', () => assert.throws(() => toggleStep(dir, '.vault-os/Plan.md', 1, true), /not a note in this vault/));
t('a non-.md file is refused', () => assert.throws(() => toggleStep(dir, '12_PLANS/Plan - Test.txt', 1, true), /not a note in this vault/));
t('a missing step is reported', () => assert.throws(() => toggleStep(dir, '12_PLANS/Plan - Test.md', 9, true), /not found/));

t('money: 1,000 → 1000', () => assert.deepStrictEqual(money('€1,000'), { low: 1000, high: 1000 }));
t('money: 2,500–4,000 → range', () => assert.deepStrictEqual(money('2,500–4,000'), { low: 2500, high: 4000 }));
t('money: 12,50 → 12.5', () => assert.deepStrictEqual(money('12,50'), { low: 12.5, high: 12.5 }));
t('money: 1 200 → 1200', () => assert.deepStrictEqual(money('€1 200'), { low: 1200, high: 1200 }));
t('money: 120–200 → range', () => assert.deepStrictEqual(money('120–200'), { low: 120, high: 200 }));
t('money: ? → null', () => assert.strictEqual(money('?'), null));
t('parsePlan reads the Steps table columns of CLAUDE.md §3', () => {
  const note = { name: 'Plan - Test', path: 'x', status: 'agreed', business: [], sections: [{ name: 'Steps', text: PLAN('\n').split('## Steps\n')[1].split('\n\n')[0] }] };
  const p = parsePlan(note);
  assert.strictEqual(p.steps.length, 2);
  assert.deepStrictEqual(p.steps[0].cost, { low: 1000, high: 1000 });
});

fs.rmSync(dir, { recursive: true, force: true });
console.log(process.exitCode ? 'FAILED' : `all ${n} passed`);
