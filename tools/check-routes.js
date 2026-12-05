'use strict';
// Checks a running Vault OS: every GET route answers JSON in time, and every security
// gate refuses what it must. Changes nothing: mutating routes are only sent requests
// that must be refused. Usage: node tools/check-routes.js [port]
const http = require('http');
const zlib = require('zlib');
const PORT = Number(process.argv[2] || 4517);
const BASE = `http://127.0.0.1:${PORT}`;

function req(path, { method = 'GET', headers = {}, body = null, host } = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const r = http.request({ host: '127.0.0.1', port: PORT, path, method, headers: { Host: host || `127.0.0.1:${PORT}`, 'Accept-Encoding': 'gzip', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        if (res.headers['content-encoding'] === 'gzip') buf = zlib.gunzipSync(buf);
        resolve({ status: res.statusCode, body: buf.toString('utf8'), ms: performance.now() - t0, type: res.headers['content-type'] || '' });
      });
    });
    r.on('error', (e) => resolve({ status: 0, body: e.message, ms: performance.now() - t0 }));
    r.setTimeout(60000, () => r.destroy(new Error('timeout')));
    if (body !== null) r.write(body);
    r.end();
  });
}

(async () => {
  let fails = 0;
  const bad = (msg) => { fails++; console.log(`FAIL ${msg}`); };
  const page = await req('/');
  const token = (/[0-9a-f]{48}/.exec(page.body) || [])[0];
  if (!token) bad('no token in the page');
  const GETS = ['/api/ping', '/api/vault', '/api/activity', '/api/news', '/api/world', '/api/world/country?id=LVA', '/api/world/trade?id=LVA',
    '/api/latvia', '/api/regions/countries', '/api/regions?id=LVA', '/api/markets', '/api/markets/chart?symbol=AAPL&range=6mo',
    '/api/today', '/api/monitor', '/api/agents', '/api/settings', '/api/chat', '/api/advisor', '/api/note?path=Home.md'];
  for (const p of GETS) {
    const r = await req(p);
    let json = true;
    try { JSON.parse(r.body); } catch { json = false; }
    const slow = r.ms > 1000;
    console.log(`${r.status === 200 && json && !slow ? 'ok  ' : 'FAIL'} GET ${p} ${r.status} ${(r.body.length / 1024).toFixed(0)} KB ${r.ms.toFixed(0)} ms${json ? '' : ' not JSON'}${slow ? ' SLOW' : ''}`);
    if (!(r.status === 200 && json && !slow)) fails++;
  }
  const P = { 'Content-Type': 'application/json', Origin: BASE };
  const gates = [
    ['wrong Host header', await req('/api/vault', { host: 'evil.example' }), 403],
    ['wrong Host on page (DNS rebinding)', await req('/', { host: `evil.example:${PORT}` }), 403],
    ['POST without token', await req('/api/news/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), 403],
    ['POST bad origin', await req('/api/news/refresh', { method: 'POST', headers: { ...P, Origin: 'http://evil.example', 'X-Vault-Token': token }, body: '{}' }), 403],
    ['POST null origin', await req('/api/news/refresh', { method: 'POST', headers: { ...P, Origin: 'null', 'X-Vault-Token': token }, body: '{}' }), 403],
    ['POST bad token', await req('/api/plans/toggle', { method: 'POST', headers: { ...P, 'X-Vault-Token': '00' }, body: '{}' }), 403],
    ['cross-site GET with side effects', await req('/api/markets/chart?symbol=ZZZQX&range=1mo', { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors' } }), 403],
    ['same-site GET (another local port)', await req('/api/world/country?id=QQQ', { headers: { 'Sec-Fetch-Site': 'same-site' } }), 403],
    ['own page GET (same-origin)', await req('/api/ping', { headers: { 'Sec-Fetch-Site': 'same-origin' } }), 200],
    ['opened directly (none)', await req('/', { headers: { 'Sec-Fetch-Site': 'none' } }), 200],
    ['static ..%2f',await req('/..%2f..%2fCLAUDE.md'), [403, 404]],
    ['static %2e%2e', await req('/%2e%2e/server.js'), [403, 404]],
    ['static backslash', await req('/..\server.js'), [403, 404]],
    ['static data/', await req('/../data/settings.json'), [403, 404]],
    ['bad percent-encoding', await req('/%E0%A4%A'), [400, 404]],
    ['note outside model', await req('/api/note?path=../.vault-os/server.js'), 404],
    ['note in dot folder', await req('/api/note?path=.vault-os%2Fconfig.json'), 404],
    ['toggle a non-plan note', await req('/api/plans/toggle', { method: 'POST', headers: { ...P, 'X-Vault-Token': token }, body: JSON.stringify({ path: 'Home.md', n: 1, done: true }) }), 400],
    ['toggle outside the vault', await req('/api/plans/toggle', { method: 'POST', headers: { ...P, 'X-Vault-Token': token }, body: JSON.stringify({ path: '../x/Plan - X.md', n: 1, done: true }) }), 400],
    ['toggle absolute path', await req('/api/plans/toggle', { method: 'POST', headers: { ...P, 'X-Vault-Token': token }, body: JSON.stringify({ path: 'C:/Windows/win.ini', n: 1, done: true }) }), 400],
    ['unknown route', await req('/api/nothing'), 404],
  ];
  for (const [name, r, want] of gates) {
    const ok = [].concat(want).includes(r.status);
    if (!ok) fails++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} gate: ${name} → ${r.status} (want ${want})`);
  }
  console.log(fails ? `${fails} problem(s)` : 'all routes and gates pass');
  process.exitCode = fails ? 1 : 0;
})();
