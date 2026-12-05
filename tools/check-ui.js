'use strict';
// Opens every Vault OS app in headless Edge, in light, dark and narrow, and reports
// console errors, uncaught exceptions, failed requests, empty windows and visible
// error text. Screenshots go to the system temp folder (never into the vault).
// Read-only: it only opens and closes windows; it presses no buttons.
// Usage: node tools/check-ui.js [port] [app,app,...]
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = Number(process.argv[2] || 4517);
const ONLY = process.argv[3] ? process.argv[3].split(',') : null;
const APPS = ['overview', 'monitor', 'start', 'latvia', 'world', 'advisor', 'plans', 'news', 'markets', 'regions', 'presentations', 'agents', 'terminal', 'notes', 'vaultmap', 'settings'];
const MODES = [
  { name: 'light', theme: 'light', w: 1400, h: 900 },
  { name: 'dark', theme: 'dark', w: 1400, h: 900 },
  { name: 'narrow', theme: 'light', w: 420, h: 860 },
  { name: 'narrow-dark', theme: 'dark', w: 420, h: 860 },
];
const EDGE = [`${process.env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`, `${process.env.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`].find((p) => fs.existsSync(p));
const DBG = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vo-ui-'));
const shots = fs.mkdtempSync(path.join(os.tmpdir(), 'vo-shots-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (!EDGE) { console.log('Edge not found'); process.exit(2); }
  const edge = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, '--no-first-run', '--disable-extensions', '--window-size=1400,900', `http://127.0.0.1:${PORT}/`], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 40 && !target; i++) {
    await sleep(250);
    try { target = (await (await fetch(`http://127.0.0.1:${DBG}/json/list`)).json()).find((t) => t.type === 'page'); } catch { /* not yet */ }
  }
  if (!target) { console.log('could not reach headless Edge'); edge.kill(); process.exit(2); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map();
  const issues = [];
  let current = 'load';
  ws.addEventListener('message', (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
    if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(msg.params.type)) issues.push(`${current}: console.${msg.params.type}: ${msg.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 300)}`);
    if (msg.method === 'Runtime.exceptionThrown') { const d = msg.params.exceptionDetails; issues.push(`${current}: exception: ${(d.exception && d.exception.description) || d.text}`.slice(0, 400)); }
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') issues.push(`${current}: log: ${msg.params.entry.text} ${msg.params.entry.url || ''}`.slice(0, 300));
    if (msg.method === 'Network.responseReceived' && msg.params.response.status >= 400) issues.push(`${current}: HTTP ${msg.params.response.status} ${msg.params.response.url}`);
    if (msg.method === 'Network.loadingFailed' && !msg.params.canceled && !/ERR_ABORTED/.test(msg.params.errorText)) issues.push(`${current}: request failed: ${msg.params.errorText}`);
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalJs = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); return r.result && r.result.result ? r.result.result.value : undefined; };
  await send('Runtime.enable'); await send('Log.enable'); await send('Network.enable'); await send('Page.enable');
  await send('Page.reload', {});
  await sleep(3000);
  const report = [];
  for (const mode of MODES) {
    await send('Emulation.setDeviceMetricsOverride', { width: mode.w, height: mode.h, deviceScaleFactor: 1, mobile: false });
    await evalJs(`document.documentElement.dataset.theme = ${JSON.stringify(mode.theme)}; true`);
    for (const app of ONLY || APPS) {
      current = `${mode.name}/${app}`;
      await evalJs(`import('/js/os.js').then((m) => { m.openApp(${JSON.stringify(app)}); return true; })`);
      await sleep(app === 'world' || app === 'latvia' || app === 'regions' || app === 'markets' ? 4500 : 2500);
      const info = await evalJs(`(() => {
        const w = document.querySelector('.win[data-app="${app}"]');
        if (!w) return { open: false };
        const b = w.querySelector('.win-body');
        const r = w.getBoundingClientRect();
        const text = (b && b.innerText) || '';
        const name = (e) => e.tagName.toLowerCase() + (e.className && typeof e.className === 'string' ? '.' + e.className.trim().split(/\\s+/).join('.') : '');
        const overEls = [...w.querySelectorAll('*')].filter((e) => e.scrollWidth > e.clientWidth + 2 && getComputedStyle(e).overflowX === 'visible' && e.clientWidth > 0);
        const over = overEls.length;
        // Boxes that scroll sideways (overflow auto or scroll), other than those marked as meant to (data-scroll-x).
        const sideEls = [...w.querySelectorAll('*')].filter((e) => e.scrollWidth > e.clientWidth + 2 && /auto|scroll/.test(getComputedStyle(e).overflowX) && e.clientWidth > 0 && !e.closest('[data-scroll-x]'));
        return { open: true, chars: text.trim().length, nodes: w.querySelectorAll('*').length, errText: [...w.querySelectorAll('.err, .l-err, [role=alert]')].map((e) => e.innerText.trim()).filter(Boolean).join(' | ').slice(0, 160),
          emptyText: [...w.querySelectorAll('.empty')].map((e) => e.innerText.trim()).filter(Boolean).join(' | ').slice(0, 120),
          offscreen: r.right > innerWidth + 2 || r.left < -2, docScroll: document.documentElement.scrollWidth > innerWidth + 2, overflowing: over,
          sideways: sideEls.length, which: [...overEls, ...sideEls].slice(0, 4).map((e) => name(e) + ' ' + e.scrollWidth + '>' + e.clientWidth).join(', ') };
      })()`);
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      if (shot.result) fs.writeFileSync(path.join(shots, `${mode.name}-${app}.png`), Buffer.from(shot.result.data, 'base64'));
      report.push({ mode: mode.name, app, ...info });
      await evalJs(`(() => { const b = document.querySelector('.win[data-app="${app}"] .close'); if (b) b.click(); return true; })()`);
      await sleep(300);
    }
  }
  // Keyboard focus: is there a visible focus style on the Start button?
  const focus = await evalJs(`(() => { const b = document.getElementById('start-btn'); b.focus(); const s = getComputedStyle(b); return { outline: s.outlineStyle + ' ' + s.outlineWidth, shadow: s.boxShadow }; })()`);
  ws.close();
  edge.kill();
  for (const r of report) {
    const flags = [!r.open && 'NOT OPEN', r.open && r.chars < 40 && 'EMPTY', r.errText && `error shown: "${r.errText}"`, r.offscreen && 'off screen', r.docScroll && 'page scrolls sideways', r.overflowing && `${r.overflowing} overflowing`, r.sideways && `${r.sideways} scroll sideways`, (r.overflowing || r.sideways) && r.which && `(${r.which})`].filter(Boolean);
    console.log(`${flags.length ? 'CHECK' : 'ok   '} ${r.mode.padEnd(11)} ${r.app.padEnd(13)} ${String(r.chars || 0).padStart(6)} chars ${String(r.nodes || 0).padStart(5)} nodes ${flags.join('; ')}${r.emptyText ? ` [empty state: ${r.emptyText}]` : ''}`);
  }
  console.log(`focus style on Start: ${JSON.stringify(focus)}`);
  console.log(issues.length ? `ISSUES (${issues.length}):\n  ${[...new Set(issues)].join('\n  ')}` : 'no console errors, exceptions or failed requests');
  console.log(`screenshots: ${shots}`);
  setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Edge still closing */ } process.exit(issues.length ? 1 : 0); }, 1500);
})();
