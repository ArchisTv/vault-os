// Settings: theme, opening full screen, starting with Windows, closing.

import { h, fill, post } from '../util.js';

export function mountSettings(body, ctx) {
  async function save(patch, failTitle) {
    try {
      const v = await post('/api/settings', patch);
      ctx.store.set('settings', v);
      if ('theme' in patch) document.documentElement.dataset.theme = v.theme;
    } catch (e) {
      ctx.notify({ title: failTitle, body: e.message, kind: 'error' });
      ctx.store.load('settings');
    }
  }

  const sw = (on, label, onchange) => h('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(Boolean(on)), 'aria-label': label, onclick: () => onchange(!on) });

  function render() {
    const s = ctx.store.get('settings');
    if (!s) { fill(body, h('p', { class: 'empty' }, 'Loading settings…')); return; }
    fill(body,
      h('div', { class: 'setting' },
        h('h3', {}, 'Look'),
        h('p', {}, 'Auto follows the Windows setting.'),
        h('div', { class: 'seg', role: 'group', 'aria-label': 'Look' }, [['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']].map(([id, t]) => h('button', {
          type: 'button', 'aria-pressed': String(s.theme === id), onclick: () => save({ theme: id }, 'The look was not saved'),
        }, t)))),
      h('div', { class: 'setting' },
        h('h3', {}, 'Open full screen'),
        h('p', {}, 'Vault OS fills the whole screen when it opens, like its own system. F11 or Start → Exit full screen leaves it.'),
        sw(s.fullscreen, 'Open full screen', (v) => save({ fullscreen: v }, 'Not saved'))),
      h('div', { class: 'setting' },
        h('h3', {}, 'How much of this computer it may use'),
        h('p', {}, `Vault OS — the server, its learner threads and the Claude sessions it starts — keeps within ${s.budget || 20}% of the processor, memory and graphics card. When the last minute goes over, the background work waits: the market news search, the news and signals refresh (at most four times in a row) and scheduled agents. The learner uses at most ${Math.max(1, Math.round(((s.cores || 4) * (s.budget || 20)) / 100))} of ${s.cores || '?'} processor threads. It runs at below-normal priority, so your own programs come first. What you start by hand never waits. The Monitor shows what it uses against this share.`),
        h('div', { class: 'seg', role: 'group', 'aria-label': 'Share of the computer' }, [10, 15, 20, 25, 35, 50].map((v) => h('button', {
          type: 'button', 'aria-pressed': String((s.budget || 20) === v), onclick: () => save({ budget: v }, 'Not saved'),
        }, `${v}%`)))),
      h('div', { class: 'setting' },
        h('h3', {}, 'Keep collecting when the window is closed'),
        h('p', {}, 'News, prices, open data and the scheduled agents keep running in the background, so no hours are missed. Off: Vault OS closes 20 minutes after the last window closes.'),
        sw(s.background !== false, 'Keep collecting when the window is closed', (v) => save({ background: v }, 'Not saved'))),
      h('div', { class: 'setting' },
        h('h3', {}, 'Start collecting when Windows starts'),
        h('p', {}, s.platform === 'win32' ? 'Starts Vault OS in the background when you sign in, without a window, and starts it again within a minute if it ever stops. Adds “Vault OS background” to your Startup folder; switching it off removes it.' : 'Only available on Windows.'),
        s.platform === 'win32' ? sw(s.bgstart, 'Start collecting when Windows starts', (v) => save({ bgstart: v }, 'Could not change the start-up setting')) : h('span')),
      h('div', { class: 'setting' },
        h('h3', {}, 'Open the window when Windows starts'),
        h('p', {}, s.platform === 'win32' ? 'Also opens the Vault OS window when you sign in. It adds a shortcut to your Startup folder; switching it off removes the shortcut.' : 'Only available on Windows.'),
        s.platform === 'win32' ? sw(s.autostart, 'Open the window when Windows starts', (v) => save({ autostart: v }, 'Could not change the start-up setting')) : h('span')),
      h('div', { class: 'setting' },
        h('h3', {}, 'Close Vault OS'),
        h('p', {}, 'Stops it on this computer, background collecting included, until you open it again from the desktop shortcut or sign in to Windows again.'),
        h('button', {
          type: 'button', class: 'btn',
          onclick: async () => {
            try { await post('/api/shutdown'); } catch { /* already stopped */ }
            document.body.append(h('div', { class: 'closed' }, h('h1', {}, 'Vault OS is closed'), h('p', { class: 'quiet' }, 'You can close this window.')));
          },
        }, 'Close now')));
  }

  const off = ctx.store.on('settings', render);
  ctx.store.ensure('settings');
  render();
  return { unmount() { off(); } };
}
