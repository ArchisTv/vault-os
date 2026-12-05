// The window reports how it is doing to the Monitor every 15 seconds: its script
// memory, how many elements the page has, which windows are open, any moment it
// froze for 50 ms or more (a "long task"), and — only while the Monitor window is
// open — its frame rate. Nothing leaves this computer.

import { post } from './util.js';

const pending = [];
let fpsOn = false;
let fps = null;
let frames = 0;
let since = 0;

const openWindows = () => [...document.querySelectorAll('.win[data-app]')].map((w) => w.dataset.app);

try {
  new PerformanceObserver((list) => {
    const apps = openWindows();
    for (const e of list.getEntries()) pending.push({ at: Math.round(performance.timeOrigin + e.startTime), ms: Math.round(e.duration), apps });
    if (pending.length > 100) pending.splice(0, pending.length - 100);
  }).observe({ type: 'longtask', buffered: true });
} catch { /* not supported */ }

function tick(t) {
  if (!fpsOn) return;
  frames++;
  if (!since) since = t;
  if (t - since >= 2000) { fps = (frames * 1000) / (t - since); frames = 0; since = t; }
  requestAnimationFrame(tick);
}

// Measures the frame rate while the Monitor window is open, and stops after.
export function setFpsWatch(on) {
  if (on === fpsOn) return;
  fpsOn = on;
  frames = 0;
  since = 0;
  if (on) requestAnimationFrame(tick); else fps = null;
}

function report() {
  if (document.hidden) return;
  const mem = performance.memory;
  const body = {
    heapMB: mem ? mem.usedJSHeapSize / 1048576 : null,
    heapLimitMB: mem ? mem.jsHeapSizeLimit / 1048576 : null,
    dom: document.getElementsByTagName('*').length,
    fps,
    windows: openWindows(),
    longTasks: pending.splice(0, pending.length),
  };
  post('/api/monitor/client', body).catch(() => {});
}

export function startPerf() {
  setTimeout(report, 4000);
  setInterval(report, 15e3);
}
