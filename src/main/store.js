'use strict';
// Tiny JSON persistence in app.getPath('userData'): settings.json and profiles.json.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const DEFAULT_SETTINGS = {
  closeToTray: true,
  startWithWindows: false,
  startMinimized: false,
  offOnLock: true,
  idleMinutes: 10, // 0 = disabled
  autoSwitch: false,
  defaultProfileId: null,
  appRules: [], // [{ process: 'chrome', profileId }]
  softFxRate: 25,
  softFxAllDevices: true,
  hotkeys: {
    brightnessUp: 'Ctrl+Alt+Up',
    brightnessDown: 'Ctrl+Alt+Down',
    nextEffect: 'Ctrl+Alt+Right',
    toggleLights: 'Ctrl+Alt+L',
  },
  hotkeysEnabled: true,
  autoSave: true, // persist user-chosen lighting to keyboard memory (debounced) so it survives closing the app
  selectedDevice: null,
  syncAll: false,
  reduceEffects: false,
  tourDone: false,
  schedule: {
    enabled: false,
    dayStart: '08:00',
    nightStart: '22:00',
    dayProfileId: null,
    nightProfileId: null,
    nightBrightness: 30,
  },
};

class JsonFile {
  constructor(file, defaults) {
    this.file = file;
    this.defaults = defaults;
    this.data = this._read();
    this._timer = null;
    this._dirty = false;
    this._writing = false;
    this._again = false;
    this._gen = 0;
  }

  _read() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(this.defaults)) return Array.isArray(raw) ? raw : [];
      return deepMerge(structuredClone(this.defaults), raw);
    } catch (e) {
      if (e.code !== 'ENOENT') {
        console.error(`[KeyGlow] could not read ${this.file}: ${e.message} — using defaults`);
        try { fs.copyFileSync(this.file, this.file + '.corrupt'); } catch (_) { /* ignore */ }
      }
      return structuredClone(this.defaults);
    }
  }

  // Debounced, asynchronous write. Never blocks the main process.
  save() {
    this._dirty = true;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this._writeAsync(), 300);
  }

  async _writeAsync() {
    clearTimeout(this._timer);
    if (this._writing) { this._again = true; return; }
    this._writing = true;
    this._dirty = false;
    const gen = ++this._gen;
    try {
      const json = JSON.stringify(this.data, null, 2);
      await fsp.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      await fsp.writeFile(tmp, json);
      // a synchronous flush() (app quit) that happened meanwhile is newer: don't overwrite it
      if (gen === this._gen) await fsp.rename(tmp, this.file);
      else await fsp.unlink(tmp).catch(() => {});
    } catch (e) {
      console.error(`[KeyGlow] could not write ${this.file}: ${e.message}`);
    }
    this._writing = false;
    if (this._again) { this._again = false; this._writeAsync(); }
  }

  // Synchronous write, only used when the app is quitting. No-op if nothing changed.
  flush() {
    clearTimeout(this._timer);
    if (!this._dirty && !this._writing) return;
    this._dirty = false;
    this._gen++;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error(`[KeyGlow] could not write ${this.file}: ${e.message}`);
    }
  }
}

function deepMerge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return base;
  for (const [k, v] of Object.entries(over)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      base[k] = deepMerge(base[k], v);
    } else {
      base[k] = v;
    }
  }
  return base;
}

function createStores(userDataDir) {
  return {
    settings: new JsonFile(path.join(userDataDir, 'settings.json'), DEFAULT_SETTINGS),
    profiles: new JsonFile(path.join(userDataDir, 'profiles.json'), []),
  };
}

module.exports = { createStores, DEFAULT_SETTINGS, deepMerge };
