'use strict';
// Read-only audit of .vault-os/data: every .json parses, every .jsonl line parses,
// sizes per folder, leftover temporary files. Usage: node tools/check-data.js
const fs = require('fs');
const path = require('path');
const DATA = path.join(__dirname, '..', 'data');
const bad = [];
const tmp = [];
const sizes = {};
let files = 0;
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    const rel = path.relative(DATA, p).split(path.sep).join('/');
    if (e.isDirectory()) { if (rel !== 'edge-profile') walk(p); continue; }
    files++;
    const st = fs.statSync(p);
    const top = rel.includes('/') ? rel.split('/').slice(0, 2).join('/') : '(root)';
    sizes[top] = (sizes[top] || 0) + st.size;
    if (/\.(tmp|part)$|~$/.test(e.name)) tmp.push(rel);
    if (st.size === 0 && /\.jsonl?$/.test(e.name)) { bad.push(`${rel}: empty`); continue; }
    if (/\.json$/.test(e.name)) {
      try { JSON.parse(fs.readFileSync(p, 'utf8')); } catch (err) { bad.push(`${rel}: ${err.message}`); }
    } else if (/\.jsonl$/.test(e.name)) {
      const lines = fs.readFileSync(p, 'utf8').split('\n');
      lines.forEach((l, i) => { if (l.trim()) { try { JSON.parse(l); } catch { bad.push(`${rel}:${i + 1}: bad line (${l.length} chars)`); } } });
    } else if (/\.gz$/.test(e.name)) {
      try { require('zlib').gunzipSync(fs.readFileSync(p)); } catch (err) { bad.push(`${rel}: ${err.message}`); }
    }
  }
}
walk(DATA);
const du = (d) => { let t = 0; const w = (x) => { for (const e of fs.readdirSync(x, { withFileTypes: true })) { const p = path.join(x, e.name); try { if (e.isDirectory()) w(p); else t += fs.statSync(p).size; } catch { /* locked */ } } }; try { w(d); } catch { /* none */ } return t; };
console.log(`files checked: ${files}`);
for (const [k, v] of Object.entries(sizes).sort((a, b) => b[1] - a[1])) console.log(`${(v / 1048576).toFixed(2).padStart(8)} MB  ${k}`);
console.log(`${(du(path.join(DATA, 'edge-profile')) / 1048576).toFixed(2).padStart(8)} MB  edge-profile (not parsed)`);
console.log(tmp.length ? `leftover temp files:\n  ${tmp.join('\n  ')}` : 'no leftover temp files');
console.log(bad.length ? `CORRUPT:\n  ${bad.join('\n  ')}` : 'all JSON parses');
process.exitCode = bad.length ? 1 : 0;
