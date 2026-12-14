'use strict';
const {
  app, BrowserWindow, ipcMain, Tray, Menu, globalShortcut, powerMonitor, dialog,
  session, desktopCapturer, nativeImage,
} = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const crypto = require('crypto');
const { DeviceManager, sanitizeState } = require('./deviceManager');
const { createStores, DEFAULT_SETTINGS, deepMerge } = require('./store');
const { ForegroundWatcher } = require('./foreground');

const MOCK = process.env.KEYGLOW_MOCK === '1';
const ROOT = path.join(__dirname, '..', '..');
const ICON = path.join(ROOT, 'assets', 'icon.png');
const TRAY_ICON = path.join(ROOT, 'assets', 'tray.png');

process.on('uncaughtException', (e) => console.error('[KeyGlow] uncaught:', e));
process.on('unhandledRejection', (e) => console.error('[KeyGlow] unhandled rejection:', e));

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
app.setAppUserModelId('com.keyglow.app');
app.setName('Star Keyboard Driver');

let win = null;
let tray = null;
let stores = null;
let quitting = false;
let activeProfileId = null;
let lightsOff = null; // { reason } - while set, brightness is forced to 0 on every keyboard (temporary state)
const dm = new DeviceManager();
const fg = new ForegroundWatcher();
const slowFastAt = {};

// ---------------- helpers ----------------
const settings = () => stores.settings.data;
const profiles = () => stores.profiles.data;

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function toast(type, msg) {
  send('toast', { type, msg });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function withTimeout(p, ms) {
  let t;
  return Promise.race([Promise.resolve(p).finally(() => clearTimeout(t)), new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })]);
}
function debounced(fn, ms) {
  let t = null;
  return () => { if (t) return; t = setTimeout(() => { t = null; fn(); }, ms); };
}

// ---------------- base state + auto-save ----------------
// "base" = the lighting the USER last chose for each keyboard (main-process source of truth).
// Software effects (setStateFast / per-key streaming), the focus timer, idle/lock "lights off" and
// the audio/screen/CPU effects only touch the keyboard's RAM; they never change base and are never saved.
const STATE_ORDER = ['effect', 'brightness', 'speed', 'hue', 'sat'];
const base = new Map();        // deviceId -> user-chosen state
const savedKey = new Map();    // deviceId -> stateKey of what is believed to be in keyboard memory
const wantSave = new Set();    // deviceIds with a user-initiated change awaiting auto-save
const autosaveTimers = new Map();
const lastSaveAt = new Map();
const perKeyUsed = new Set();
const AUTOSAVE_DELAY = 1500;
const AUTOSAVE_MIN_GAP = 4000; // flash/EEPROM wear limiter: at most one auto-save per keyboard per 4 s
let fxRunning = null;          // software effect kind reported by the renderer
let lastFastAt = 0;
let fastBlockedUntil = 0;
let shuttingDown = false;
let lastSavedNotice = 0;

function stateKey(s) {
  const c = sanitizeState(s);
  return STATE_ORDER.map((k) => (c[k] === undefined ? '' : c[k])).join(',');
}
// keys where the keyboard (as tracked in RAM) differs from the user's chosen state
function diffFromBase(rec) {
  const b = base.get(rec.id) || {};
  const out = {};
  for (const k of STATE_ORDER) if (b[k] !== undefined && b[k] !== rec.state[k]) out[k] = b[k];
  return out;
}
function canSave(rec) {
  return !!(rec && rec.info && rec.info.capabilities && rec.info.capabilities.save);
}
function initBase(d) {
  base.set(d.id, sanitizeState(d.state));
  savedKey.set(d.id, stateKey(d.state)); // what the keyboard reported on connect is what it has stored
  wantSave.delete(d.id);
}
function dropBase(id) {
  base.delete(id); savedKey.delete(id); wantSave.delete(id); lastSaveAt.delete(id); perKeyUsed.delete(id);
  clearTimeout(autosaveTimers.get(id)); autosaveTimers.delete(id);
}
// Record a lighting change as the user's choice. persist=false for automatic changes (per-app profile, schedule).
function userChanged(id, partial, persist = true) {
  base.set(id, { ...(base.get(id) || {}), ...sanitizeState(partial) });
  if (persist) { wantSave.add(id); scheduleAutosave(id); }
}
function scheduleAutosave(id, delay = AUTOSAVE_DELAY) {
  clearTimeout(autosaveTimers.get(id));
  autosaveTimers.delete(id);
  if (shuttingDown || !settings().autoSave || !wantSave.has(id)) return;
  const rec = dm.get(id);
  if (!rec || !canSave(rec)) { wantSave.delete(id); return; }
  if (stateKey(base.get(id)) === savedKey.get(id)) { wantSave.delete(id); return; } // nothing changed since last save
  autosaveTimers.set(id, setTimeout(() => runAutosave(id).catch(() => {}), delay));
}
function rearmAutosave() {
  for (const id of wantSave) scheduleAutosave(id);
}
async function runAutosave(id) {
  autosaveTimers.delete(id);
  const rec = dm.get(id);
  if (shuttingDown || !rec || !wantSave.has(id) || !settings().autoSave) return;
  // never persist a temporary state: software effect running, lights forced off, slider still being dragged
  if (fxRunning || lightsOff) return; // re-armed when the effect stops / lights come back
  if (Date.now() - lastFastAt < 900) return scheduleAutosave(id, AUTOSAVE_DELAY);
  const gap = Date.now() - (lastSaveAt.get(id) || 0);
  if (gap < AUTOSAVE_MIN_GAP) return scheduleAutosave(id, AUTOSAVE_MIN_GAP - gap);
  const key = stateKey(base.get(id));
  if (key === savedKey.get(id)) { wantSave.delete(id); return; }
  try {
    await dm.call(id, 'save');
    savedKey.set(id, key);
    lastSaveAt.set(id, Date.now());
    console.log(`[KeyGlow] auto-saved lighting to keyboard ${id}`);
    if (stateKey(base.get(id)) === key) wantSave.delete(id);
    else scheduleAutosave(id);
    const now = Date.now();
    if (now - lastSavedNotice > 8000) { lastSavedNotice = now; send('saved', { id, auto: true }); }
  } catch (e) {
    console.error('[KeyGlow] auto-save failed:', e.message);
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1040,
    minHeight: 680,
    show: false,
    backgroundColor: '#0a0a0f',
    icon: ICON,
    title: 'Star Keyboard Driver',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0a0a0f', symbolColor: '#00f0ff', height: 38 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false, // software effects must keep running while hidden in tray
    },
  });
  win.removeMenu();
  win.loadFile(path.join(ROOT, 'src', 'renderer', 'index.html'));

  const startHidden = process.argv.includes('--hidden') || settings().startMinimized;
  win.once('ready-to-show', () => {
    if (!startHidden) win.show();
  });
  // Windows shutdown / restart / log off: put the keyboards back as fast as possible
  win.on('session-end', () => { quitting = true; shutdownDevices(); });
  win.on('close', (e) => {
    if (!quitting && settings().closeToTray && tray) {
      e.preventDefault();
      win.hide();
    }
  });
  win.webContents.on('render-process-gone', (_e, d) => console.error('[KeyGlow] renderer gone:', d.reason));
  win.webContents.on('console-message', (e) => {
    const level = e.level !== undefined ? e.level : 'info';
    if (level === 'error' || level === 3) console.error('[renderer]', e.message);
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Dev aid: KEYGLOW_SCREENSHOT=<dir> saves screenshots of each page shortly after load.
  if (process.env.KEYGLOW_SCREENSHOT) {
    win.webContents.once('did-finish-load', async () => {
      const dir = process.env.KEYGLOW_SCREENSHOT;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      await wait(2500);
      for (const page of ['tour', 'devices', 'lighting', 'effects', 'profiles', 'settings']) {
        try {
          if (page !== 'tour') {
            await win.webContents.executeJavaScript(`document.getElementById('tourSkip') && !document.getElementById('tour').classList.contains('hidden') && document.getElementById('tourSkip').click(); 0`);
            send('nav', page);
          }
          await wait(700);
          const img = await win.webContents.capturePage();
          fs.writeFileSync(path.join(dir, `${page}.png`), img.toPNG());
        } catch (e) {
          console.error('[KeyGlow] screenshot failed', e.message);
        }
      }
      console.log('[KeyGlow] screenshots written');
    });
  }
}

function showWindow(page) {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (page) send('nav', page);
}

// ---------------- tray ----------------
function buildTray() {
  try {
    let img = nativeImage.createFromPath(TRAY_ICON);
    if (img.isEmpty()) img = nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 });
    tray = new Tray(img);
    tray.setToolTip('Star Keyboard Driver');
    tray.on('click', () => showWindow());
    refreshTrayMenu();
  } catch (e) {
    console.error('[KeyGlow] tray failed:', e.message);
    tray = null;
  }
}

function refreshTrayMenu() {
  if (!tray) return;
  const profItems = profiles().length
    ? profiles().map((p) => ({
        label: p.name,
        type: 'radio',
        checked: p.id === activeProfileId,
        click: () => applyProfile(p.id, 'tray'),
      }))
    : [{ label: 'No profiles yet', enabled: false }];
  const devCount = dm.list().length;
  const menu = Menu.buildFromTemplate([
    { label: `Star Keyboard Driver — ${devCount} keyboard${devCount === 1 ? '' : 's'}`, enabled: false },
    { type: 'separator' },
    { label: 'Show Star Keyboard Driver', click: () => showWindow() },
    { label: 'Profiles', submenu: profItems },
    { label: lightsOff ? 'Turn lights on' : 'Turn lights off', click: () => toggleLights('manual') },
    { type: 'separator' },
    { label: 'Quit', click: () => quitApp() },
  ]);
  tray.setContextMenu(menu);
}

// ---------------- lighting actions ----------------
function connected() {
  return dm.all();
}

// Lights off/on is a temporary override: base (the user's lighting) is never touched, so turning
// lights on (or quitting) always restores exactly what the user chose. Writes are queued, not awaited.
async function setLightsOff(off, reason) {
  if (off) {
    if (lightsOff) return;
    lightsOff = { reason };
    send('lights:changed', { off: true, reason });
    for (const rec of connected()) dm.setState(rec.id, { brightness: 0 }).catch(() => {});
  } else {
    if (!lightsOff) return;
    lightsOff = null;
    for (const rec of connected()) {
      const st = diffFromBase(rec);
      if (Object.keys(st).length) dm.setState(rec.id, st).catch(() => {});
    }
    send('lights:changed', { off: false, reason });
    rearmAutosave();
  }
  refreshTrayMenu();
}

function toggleLights(reason) {
  return setLightsOff(!lightsOff, reason);
}

function stepBrightness(dir) {
  if (lightsOff) setLightsOff(false, 'hotkey');
  for (const rec of connected()) {
    const cap = (rec.info.capabilities && rec.info.capabilities.brightness) || { min: 0, max: 255 };
    const step = Math.max(1, Math.round((cap.max - cap.min) / 10));
    const b = base.get(rec.id) || {};
    const cur = b.brightness != null ? b.brightness : rec.state.brightness != null ? rec.state.brightness : cap.max;
    const next = Math.max(cap.min, Math.min(cap.max, cur + dir * step));
    userChanged(rec.id, { brightness: next });
    dm.setState(rec.id, diffFromBase(rec)).catch(() => {});
  }
}

function nextEffect() {
  if (lightsOff) setLightsOff(false, 'hotkey');
  send('fx:stop', { restore: false });
  fastBlockedUntil = Date.now() + 250; // drop frames of the effect that is being stopped
  for (const rec of connected()) {
    const effects = ((rec.info.capabilities && rec.info.capabilities.effects) || []).filter((e) => !/^off$/i.test(e.name));
    if (!effects.length) continue;
    const cur = (base.get(rec.id) || {}).effect !== undefined ? base.get(rec.id).effect : rec.state.effect;
    const idx = effects.findIndex((e) => e.id === cur);
    const nxt = effects[(idx + 1) % effects.length];
    userChanged(rec.id, { effect: nxt.id });
    dm.setState(rec.id, diffFromBase(rec)).catch(() => {});
  }
}

// ---------------- profiles ----------------
function newId() {
  return crypto.randomBytes(6).toString('hex');
}

function snapshotLighting() {
  const lighting = {};
  // a profile captures the user's lighting, not a temporary effect / lights-off state
  for (const rec of connected()) lighting[rec.key] = { ...rec.state, ...(base.get(rec.id) || {}) };
  return lighting;
}

async function applyProfile(id, reason = 'manual') {
  const p = profiles().find((x) => x.id === id);
  if (!p) throw new Error('Profile not found');
  send('fx:stop', { restore: false });
  fastBlockedUntil = Date.now() + 250; // drop frames of a software effect that is being stopped
  if (lightsOff && reason !== 'auto' && reason !== 'schedule') await setLightsOff(false, 'profile');
  const persist = reason === 'manual' || reason === 'tray'; // per-app / schedule switches are not written to keyboard memory
  let applied = 0;
  for (const rec of connected()) {
    let st = p.lighting && p.lighting[rec.key];
    if (!st && p.lighting) {
      const sameDriver = Object.keys(p.lighting).find((k) => k.split(':')[0] === rec.driverId);
      if (sameDriver) st = p.lighting[sameDriver];
    }
    if (!st) continue;
    applied++;
    userChanged(rec.id, st, persist);
    if (!lightsOff) dm.setState(rec.id, st).catch(() => {});
  }
  activeProfileId = id;
  send('profile:active', { id, reason, applied });
  refreshTrayMenu();
  return { applied };
}

function emitProfiles() {
  send('profiles:changed', profiles());
  refreshTrayMenu();
}

// ---------------- per-app auto switch ----------------
let lastAutoProfile = null;
function onForeground(name) {
  send('foreground', { name, recent: fg.recent });
  const s = settings();
  if (!s.autoSwitch || !name) return;
  const self = path.basename(process.execPath, '.exe').toLowerCase();
  if (name.toLowerCase() === self || name.toLowerCase() === 'keyglow') return;
  const norm = (n) => String(n || '').toLowerCase().replace(/\.exe$/, '').trim();
  const rule = (s.appRules || []).find((r) => r.process && norm(r.process) === norm(name));
  const target = rule ? rule.profileId : s.defaultProfileId;
  if (!target || target === lastAutoProfile) return;
  if (!profiles().some((p) => p.id === target)) return;
  lastAutoProfile = target;
  applyProfile(target, 'auto').catch(() => {});
  if (rule) toast('info', `Switched profile for ${name}`);
}

function syncForegroundWatcher() {
  if (settings().autoSwitch) fg.start();
  else { fg.stop(); lastAutoProfile = null; }
}

// ---------------- hotkeys ----------------
function registerHotkeys() {
  globalShortcut.unregisterAll();
  const s = settings();
  if (!s.hotkeysEnabled) return [];
  const actions = {
    brightnessUp: () => stepBrightness(+1),
    brightnessDown: () => stepBrightness(-1),
    nextEffect: () => nextEffect(),
    toggleLights: () => toggleLights('hotkey'),
  };
  const failed = [];
  for (const [action, accel] of Object.entries(s.hotkeys || {})) {
    if (!accel || !actions[action]) continue;
    try {
      if (!globalShortcut.register(accel, actions[action])) failed.push(accel);
    } catch (e) {
      failed.push(accel);
    }
  }
  if (failed.length) toast('warn', `Hotkey unavailable (in use or invalid): ${failed.join(', ')}`);
  return failed;
}

// ---------------- lock / idle ----------------
let idleTimer = null;
let screenLocked = false;
function startPowerWatch() {
  powerMonitor.on('lock-screen', () => { screenLocked = true; if (settings().offOnLock) setLightsOff(true, 'lock'); });
  powerMonitor.on('unlock-screen', () => { screenLocked = false; if (lightsOff && lightsOff.reason === 'lock') setLightsOff(false, 'unlock'); });
  powerMonitor.on('suspend', () => { if (settings().offOnLock) setLightsOff(true, 'lock'); });
  powerMonitor.on('resume', () => {
    setTimeout(() => dm.poll(), 1500);
    // woke up without a lock screen: nothing will fire "unlock", so bring the lights back
    setTimeout(() => { if (lightsOff && lightsOff.reason === 'lock' && !screenLocked) setLightsOff(false, 'resume'); }, 2500);
  });
  idleTimer = setInterval(() => {
    const mins = Number(settings().idleMinutes) || 0;
    let idle = 0;
    try { idle = powerMonitor.getSystemIdleTime(); } catch (_) { return; }
    if (mins > 0 && idle >= mins * 60 && !lightsOff) setLightsOff(true, 'idle');
    else if (lightsOff && lightsOff.reason === 'idle' && idle < 5) setLightsOff(false, 'active');
  }, 3000);
}

// ---------------- day/night schedule ----------------
let scheduleTimer = null;
let schedulePhase = null; // 'day' | 'night'
let preDim = null; // { [deviceId]: brightness }
function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
function currentPhase(sc) {
  const d = minutesOf(sc.dayStart), n = minutesOf(sc.nightStart);
  if (d == null || n == null || d === n) return 'day';
  const now = new Date();
  const t = now.getHours() * 60 + now.getMinutes();
  return d < n ? (t >= d && t < n ? 'day' : 'night') : (t >= n && t < d ? 'night' : 'day');
}
async function checkSchedule() {
  const sc = settings().schedule || {};
  if (!sc.enabled) {
    if (preDim) restoreDim();
    schedulePhase = null;
    return;
  }
  if (!connected().length) return;
  const phase = currentPhase(sc);
  if (phase === schedulePhase) return;
  schedulePhase = phase;
  const profId = phase === 'day' ? sc.dayProfileId : sc.nightProfileId;
  if (profId && profiles().some((p) => p.id === profId)) {
    preDim = null;
    await applyProfile(profId, 'schedule').catch(() => {});
    toast('info', `${phase === 'day' ? 'Day' : 'Night'} schedule: profile applied`);
  } else if (phase === 'night') {
    const pctv = Math.max(0, Math.min(100, Number(sc.nightBrightness) || 0));
    preDim = {};
    for (const rec of connected()) {
      const max = (rec.info.capabilities.brightness || { max: 255 }).max;
      const cur = (base.get(rec.id) || {}).brightness != null ? base.get(rec.id).brightness : rec.state.brightness;
      preDim[rec.id] = cur;
      const target = Math.round((max * pctv) / 100);
      if (cur == null || cur > target) {
        userChanged(rec.id, { brightness: target }, false); // automatic: kept as base for quit/restore, never auto-saved
        if (!lightsOff) dm.setState(rec.id, { brightness: target }).catch(() => {});
      }
    }
    toast('info', `Night schedule: brightness dimmed to ${pctv}%`);
  } else if (preDim) {
    restoreDim();
  }
}
function restoreDim() {
  for (const rec of connected()) {
    if (preDim && preDim[rec.id] != null) {
      userChanged(rec.id, { brightness: preDim[rec.id] }, false);
      if (!lightsOff) dm.setState(rec.id, { brightness: preDim[rec.id] }).catch(() => {});
    }
  }
  preDim = null;
}
function startSchedule() {
  scheduleTimer = setInterval(() => checkSchedule().catch(() => {}), 30000);
  setTimeout(() => checkSchedule().catch(() => {}), 4000);
}

// ---------------- CPU ----------------
let lastCpu = null;
function cpuLoad() {
  const cpus = os.cpus();
  let idle = 0, total = 0;
  for (const c of cpus) {
    for (const v of Object.values(c.times)) total += v;
    idle += c.times.idle;
  }
  let load = 0;
  if (lastCpu) {
    const dt = total - lastCpu.total;
    load = dt > 0 ? 1 - (idle - lastCpu.idle) / dt : 0;
  }
  lastCpu = { idle, total };
  return Math.max(0, Math.min(1, load));
}

// ---------------- settings side effects ----------------
function applyLoginItem() {
  try {
    app.setLoginItemSettings({ openAtLogin: !!settings().startWithWindows, args: ['--hidden'] });
  } catch (e) {
    toast('error', `Could not change startup setting: ${e.message}`);
  }
}

// ---------------- IPC ----------------
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });
}

function setupIpc() {
  handle('app:info', () => ({
    version: app.getVersion(),
    mock: MOCK,
    drivers: dm.driverLoad,
    userData: app.getPath('userData'),
    lightsOff: lightsOff ? lightsOff.reason : null,
    activeProfileId,
  }));
  handle('devices:list', () => dm.list());
  handle('devices:rescan', async () => { dm.failed.clear(); await dm.poll(); return dm.list(); });
  handle('device:getState', (id) => dm.refreshState(id));
  // User-initiated change. Replies immediately (optimistic): the renderer never waits for the keyboard.
  // Write failures surface through dm's own error toasts.
  handle('device:setState', (id, partial) => {
    const rec = dm.get(id);
    if (!rec) throw new Error('Device not connected');
    if (lightsOff) setLightsOff(false, 'user');
    userChanged(id, partial);
    dm.setState(id, partial, { silent: true }).then((r) => {
      if (r && r.ok === false) toast('error', `${(rec.info && rec.info.name) || 'Keyboard'}: ${r.error}`);
    }).catch(() => {});
    return true;
  });
  // Streamed, temporary updates (software effects, slider drags). Never auto-saved, never change base.
  ipcMain.on('device:setStateFast', (_e, id, partial) => {
    if (lightsOff || shuttingDown || Date.now() < fastBlockedUntil) return;
    lastFastAt = Date.now();
    // Boards whose set-effect command writes to flash opt out of streamed updates:
    // allow at most ~3 writes/s so slider drags still work but software effects can't wear the flash.
    const rec = dm.get(id);
    if (rec && rec.info && rec.info.capabilities && rec.info.capabilities.softwareEffects === false) {
      const now = Date.now();
      slowFastAt[id] = slowFastAt[id] || 0;
      if (now - slowFastAt[id] < 350) return;
      slowFastAt[id] = now;
    }
    dm.setState(id, partial, { silent: true }).catch(() => {});
  });
  ipcMain.on('device:setPerKeyFast', (_e, id, colors) => {
    if (lightsOff || shuttingDown || Date.now() < fastBlockedUntil) return;
    perKeyUsed.add(id);
    dm.setPerKey(id, colors);
  });
  ipcMain.on('fx:state', (_e, kind) => {
    const was = fxRunning;
    fxRunning = kind || null;
    if (was && !fxRunning) rearmAutosave();
  });
  handle('device:save', async (id) => {
    const rec = dm.get(id);
    if (!rec) throw new Error('Device not connected');
    if (!rec.info.capabilities || !rec.info.capabilities.save) throw new Error('This keyboard does not support saving');
    clearTimeout(autosaveTimers.get(id)); autosaveTimers.delete(id);
    await dm.call(id, 'save');
    if (!fxRunning && !lightsOff) {
      savedKey.set(id, stateKey(base.get(id) || rec.state));
      lastSaveAt.set(id, Date.now());
      wantSave.delete(id);
    }
    return true;
  });
  handle('device:reset', (id) => {
    const rec = dm.get(id);
    if (!rec) throw new Error('Device not connected');
    if (!rec.initialState) throw new Error('No initial state recorded');
    if (lightsOff) setLightsOff(false, 'user');
    fastBlockedUntil = Date.now() + 250;
    userChanged(id, rec.initialState);
    dm.setState(id, rec.initialState).catch(() => {});
    return { ...rec.state };
  });

  handle('settings:get', () => settings());
  handle('settings:set', (patch) => {
    const before = JSON.stringify(settings().hotkeys) + settings().hotkeysEnabled;
    const prevLogin = settings().startWithWindows;
    const prevAuto = settings().autoSave;
    stores.settings.data = deepMerge(settings(), patch || {});
    if (patch && Array.isArray(patch.appRules)) stores.settings.data.appRules = patch.appRules;
    stores.settings.save();
    let failedHotkeys = [];
    if (JSON.stringify(settings().hotkeys) + settings().hotkeysEnabled !== before) failedHotkeys = registerHotkeys();
    if (settings().startWithWindows !== prevLogin) applyLoginItem();
    if (settings().autoSave !== prevAuto) {
      if (settings().autoSave) {
        // switched on: anything chosen since is now worth persisting
        for (const rec of connected()) {
          if (canSave(rec) && stateKey(base.get(rec.id)) !== savedKey.get(rec.id)) wantSave.add(rec.id);
        }
        rearmAutosave();
      } else {
        for (const t of autosaveTimers.values()) clearTimeout(t);
        autosaveTimers.clear();
      }
    }
    syncForegroundWatcher();
    if (patch && patch.schedule) { schedulePhase = null; checkSchedule().catch(() => {}); }
    return { settings: settings(), failedHotkeys };
  });
  handle('hotkeys:suspend', (on) => {
    if (on) globalShortcut.unregisterAll();
    else registerHotkeys();
    return true;
  });

  handle('profiles:list', () => profiles());
  handle('profiles:create', (name) => {
    const p = { id: newId(), name: String(name || 'New profile').slice(0, 60), createdAt: Date.now(), lighting: snapshotLighting() };
    if (!Object.keys(p.lighting).length) throw new Error('Connect a keyboard first — profiles capture the current lighting');
    profiles().push(p);
    stores.profiles.save();
    activeProfileId = p.id;
    emitProfiles();
    send('profile:active', { id: p.id, reason: 'create' });
    return p;
  });
  handle('profiles:overwrite', (id) => {
    const p = profiles().find((x) => x.id === id);
    if (!p) throw new Error('Profile not found');
    p.lighting = { ...p.lighting, ...snapshotLighting() };
    p.updatedAt = Date.now();
    stores.profiles.save();
    emitProfiles();
    return p;
  });
  handle('profiles:rename', (id, name) => {
    const p = profiles().find((x) => x.id === id);
    if (!p) throw new Error('Profile not found');
    p.name = String(name || p.name).slice(0, 60);
    stores.profiles.save();
    emitProfiles();
    return p;
  });
  handle('profiles:delete', (id) => {
    stores.profiles.data = profiles().filter((x) => x.id !== id);
    const s = settings();
    if (s.defaultProfileId === id) s.defaultProfileId = null;
    s.appRules = (s.appRules || []).filter((r) => r.profileId !== id);
    stores.settings.save();
    stores.profiles.save();
    if (activeProfileId === id) activeProfileId = null;
    emitProfiles();
    return true;
  });
  handle('profiles:apply', (id) => applyProfile(id, 'manual'));
  handle('profiles:export', async (id) => {
    const list = id ? profiles().filter((p) => p.id === id) : profiles();
    if (!list.length) throw new Error('Nothing to export');
    const r = await dialog.showSaveDialog(win, {
      title: 'Export profiles',
      defaultPath: `keyglow-${id ? list[0].name.replace(/[^\w-]+/g, '_') : 'profiles'}.json`,
      filters: [{ name: 'KeyGlow profiles', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return null;
    await fsp.writeFile(r.filePath, JSON.stringify({ app: 'KeyGlow', format: 1, profiles: list }, null, 2));
    return r.filePath;
  });
  handle('profiles:import', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Import profiles',
      properties: ['openFile'],
      filters: [{ name: 'KeyGlow profiles', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePaths.length) return 0;
    let parsed;
    try {
      parsed = JSON.parse(await fsp.readFile(r.filePaths[0], 'utf8'));
    } catch (e) {
      throw new Error(`Not a valid JSON file: ${e.message}`);
    }
    const incoming = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.profiles) ? parsed.profiles : null;
    if (!incoming) throw new Error('File does not contain KeyGlow profiles');
    let n = 0;
    for (const raw of incoming) {
      if (!raw || typeof raw !== 'object' || !raw.lighting || typeof raw.lighting !== 'object') continue;
      const lighting = {};
      for (const [k, v] of Object.entries(raw.lighting)) lighting[String(k)] = sanitizeState(v);
      const exists = profiles().some((p) => p.id === raw.id);
      profiles().push({ id: exists || !raw.id ? newId() : String(raw.id), name: String(raw.name || 'Imported').slice(0, 60), createdAt: Date.now(), lighting });
      n++;
    }
    if (!n) throw new Error('No valid profiles found in file');
    stores.profiles.save();
    emitProfiles();
    return n;
  });

  handle('system:cpu', () => cpuLoad());
  handle('system:recentApps', () => ({ current: fg.current, recent: fg.recent, running: !!fg.child }));
  handle('lights:set', (off) => setLightsOff(!!off, 'manual'));
  handle('lights:toggle', () => toggleLights('manual'));
}

// ---------------- boot ----------------
app.whenReady().then(() => {
  stores = createStores(app.getPath('userData'));
  console.log(`[KeyGlow] Star Keyboard Driver starting${MOCK ? ' (MOCK mode)' : ''}; userData=${app.getPath('userData')}`);

  session.defaultSession.setDisplayMediaRequestHandler((req, callback) => {
    desktopCapturer.getSources({ types: ['screen'] })
      .then((sources) => {
        if (!sources.length) return callback({});
        const grant = { video: sources[0] };
        if (req.audioRequested) grant.audio = 'loopback';
        callback(grant);
      })
      .catch(() => callback({}));
  });
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(['media', 'display-capture', 'clipboard-sanitized-write'].includes(permission));
  });

  setupIpc();
  dm.loadDrivers();
  // 'changed' can fire in bursts (errors, hot-plug): coalesce UI/tray updates
  const pushDevices = debounced(() => { send('devices:changed', dm.list()); refreshTrayMenu(); }, 80);
  dm.on('changed', pushDevices);
  dm.on('connected', (d) => {
    initBase(d); // startup/hot-plug: adopt what the keyboard reports, never overwrite it
    toast('success', `${d.name} connected`);
    if (lightsOff) dm.setState(d.id, { brightness: 0 }).catch(() => {});
  });
  dm.on('disconnected', (d) => { dropBase(d.id); toast('warn', `${d.name || 'Keyboard'} disconnected`); });
  dm.on('state', (p) => send('device:state', p));
  dm.on('toast', (t) => send('toast', t));

  fg.on('change', onForeground);

  createWindow();
  buildTray();
  registerHotkeys();
  applyLoginItem();
  syncForegroundWatcher();
  startPowerWatch();
  startSchedule();
  cpuLoad();
  dm.start(2000);
  // dev aid (mock mode only): KEYGLOW_SELFTEST_QUIT=<ms> exercises the real quit path
  if (MOCK && process.env.KEYGLOW_SELFTEST_QUIT) setTimeout(() => quitApp(), Number(process.env.KEYGLOW_SELFTEST_QUIT) || 5000);
});

// ---------------- quit ----------------
// Sequence (about 1.5 s worst case, every step time-boxed so an unplugged keyboard cannot hang it):
//   1. stop accepting streamed effect frames, stop timers
//   2. per keyboard: put back the user's lighting (undo software effect / lights-off / per-key mode)
//   3. flush a pending auto-save
//   4. quit
let shutdownPromise = null;
let shutdownDone = false;

async function restoreAndSave(rec) {
  const id = rec.id;
  try {
    // only touch the keyboard if it is not already showing the user's lighting (per-key streaming: always re-send)
    const st = perKeyUsed.has(id) ? { ...(base.get(id) || {}) } : diffFromBase(rec);
    if (Object.keys(st).length) await withTimeout(dm.setState(id, st), 800);
  } catch (e) {
    console.warn(`[KeyGlow] shutdown: restore failed for ${id}: ${e.message}`);
  }
  try {
    const key = stateKey(base.get(id));
    if (settings().autoSave && wantSave.has(id) && canSave(rec) && key !== savedKey.get(id)) {
      await withTimeout(dm.call(id, 'save'), 1000);
      savedKey.set(id, key);
      wantSave.delete(id);
      console.log(`[KeyGlow] shutdown: saved lighting to ${(rec.info && rec.info.name) || id}`);
    }
  } catch (e) {
    console.warn(`[KeyGlow] shutdown: save failed for ${id}: ${e.message}`);
  }
}

function shutdownDevices() {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  for (const t of autosaveTimers.values()) clearTimeout(t);
  autosaveTimers.clear();
  clearInterval(idleTimer);
  clearInterval(scheduleTimer);
  fg.stop();
  send('fx:stop', { restore: false });
  const t0 = Date.now();
  shutdownPromise = Promise.race([
    Promise.all(connected().map((rec) => restoreAndSave(rec))),
    sleep(1500),
  ]).catch(() => {}).then(() => { console.log(`[KeyGlow] shutdown: devices settled in ${Date.now() - t0} ms`); });
  return shutdownPromise;
}

function quitApp() {
  quitting = true;
  app.quit();
}

app.on('second-instance', () => showWindow());
app.on('window-all-closed', () => {
  if (!tray || !settings().closeToTray) quitApp();
});
app.on('before-quit', (e) => {
  quitting = true;
  if (shutdownDone) return;
  e.preventDefault();
  shutdownDevices()
    .then(() => Promise.race([dm.stop(), sleep(500)])) // close HID handles (time-boxed)
    .catch(() => {})
    .finally(() => { shutdownDone = true; app.quit(); });
});
app.on('will-quit', () => {
  // synchronous cleanup only (an async will-quit cannot be resumed reliably)
  globalShortcut.unregisterAll();
  fg.stop();
  clearInterval(idleTimer);
  clearInterval(scheduleTimer);
  if (stores) { stores.settings.flush(); stores.profiles.flush(); }
});

module.exports = { DEFAULT_SETTINGS };
