'use strict';
// Owner settings for Vault OS: theme, opening full screen, starting with Windows.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { readJson, writeJson } = require('./fetchutil');

const THEMES = new Set(['auto', 'light', 'dark']);

class Settings {
  constructor({ appDir, dataDir, log }) {
    this.appDir = appDir;
    this.file = path.join(dataDir, 'settings.json');
    this.log = log;
    // background: keep running and collecting when no window is open.
    // budget: the share of the computer Vault OS may use, in percent (governor.js);
    // the learner also uses at most this share of the processor threads.
    const saved = readJson(this.file, {});
    // localai: the local AI (Ollama) may run; off stops it (localai.js).
    this.values = { theme: 'auto', fullscreen: false, background: true, budget: 20, localai: true, ...(saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}) };
    // A hand-edited or damaged file must not reach the page: the theme is written into its HTML.
    if (!THEMES.has(this.values.theme)) this.values.theme = 'auto';
    this.values.fullscreen = this.values.fullscreen === true;
    this.values.background = this.values.background !== false;
    this.values.localai = this.values.localai !== false;
    const startup = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    this.startupLink = path.join(startup, 'Vault OS.lnk');
    // Starts the background keeper at sign-in: the server runs (and is restarted
    // if it stops) without opening a window.
    this.backgroundLink = path.join(startup, 'Vault OS background.lnk');
  }

  view() {
    const win = process.platform === 'win32';
    return {
      ...this.values,
      autostart: win && fs.existsSync(this.startupLink),
      bgstart: win && fs.existsSync(this.backgroundLink),
      platform: process.platform,
      cores: os.cpus().length,
      totalGB: Math.round(os.totalmem() / 1024 ** 3),
    };
  }

  async set(patch) {
    if ('theme' in patch && THEMES.has(patch.theme)) this.values.theme = patch.theme;
    if ('fullscreen' in patch) this.values.fullscreen = Boolean(patch.fullscreen);
    if ('background' in patch) this.values.background = Boolean(patch.background);
    if ('localai' in patch) this.values.localai = Boolean(patch.localai);
    // The share of the computer Vault OS may use (processor, memory, graphics): 5–50%.
    if ('budget' in patch) {
      const b = Math.round(Number(patch.budget));
      if (Number.isFinite(b) && b >= 5 && b <= 50) this.values.budget = b;
    }
    writeJson(this.file, this.values);
    if ('autostart' in patch) await this.setAutostart(Boolean(patch.autostart));
    if ('bgstart' in patch) await this.setAutostart(Boolean(patch.bgstart), true);
    return this.view();
  }

  // A shortcut in the Windows Startup folder; removing it undoes this completely.
  // background = the keeper that runs the server without a window.
  setAutostart(on, background = false) {
    if (process.platform !== 'win32') throw new Error('Starting with the computer is only set up for Windows.');
    const link = background ? this.backgroundLink : this.startupLink;
    if (!on) {
      try { fs.unlinkSync(link); } catch { /* already gone */ }
      return Promise.resolve();
    }
    const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const launch = path.join(this.appDir, 'launch.ps1');
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = [
      `$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${q(link)})`,
      `$s.TargetPath = ${q(ps)}`,
      `$s.Arguments = ${q(`-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${launch}"${background ? ' -Background' : ''}`)}`,
      `$s.WorkingDirectory = ${q(this.appDir)}`,
      `$s.IconLocation = ${q(`${path.join(this.appDir, 'vault-os.ico')},0`)}`,
      '$s.WindowStyle = 7',
      `$s.Description = ${q('Vault OS')}`,
      '$s.Save()',
    ].join('; ');
    return new Promise((resolve, reject) => {
      const p = spawn(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
      let err = '';
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 && fs.existsSync(link) ? resolve() : reject(new Error(err.trim() || 'The shortcut could not be created.'))));
    });
  }
}

module.exports = { Settings };
