'use strict';
const slowFastAt = {};
const {
  app, BrowserWindow, ipcMain, Tray, Menu, globalShortcut, powerMonitor, dialog,
  session, desktopCapturer, nativeImage,
} = require('electron');
const path = require('path');
const fs = require('fs');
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
let lightsOff = null; // { reason, saved: { [deviceId]: state } }
const dm = new DeviceManager();
const fg = new ForegroundWatcher();

// ---------------- helpers ----------------
const settings = () => stores.settings.data;
const profiles = () => stores.profiles.data;

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function toast(type, msg) {
  send('toast', { type, msg });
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
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
}

// ---------------- lighting actions ----------------
function connected() {
  return dm.all();
}

async function setLightsOff(off, reason) {
  if (off) {
    if (lightsOff) return;
    const saved = {};
    for (const rec of connected()) saved[rec.id] = { ...rec.state };
    lightsOff = { reason, saved };
    send('lights:changed', { off: true, reason });
    await Promise.all(connected().map((rec) => dm.setState(rec.id, { brightness: 0 }).catch(() => {})));
  } else {
    if (!lightsOff) return;
    const { saved } = lightsOff;
    lightsOff = null;
    await Promise.all(connected().map((rec) => {
      const st = saved[rec.id];
      return st ? dm.setState(rec.id, st).catch(() => {}) : null;
    }));
    send('lights:changed', { off: false, reason });
  }
  refreshTrayMenu();
}

function toggleLights(reason) {
  return setLightsOff(!lightsOff, reason);
}

async function stepBrightness(dir) {
  if (lightsOff) await setLightsOff(false, 'hotkey');
  for (const rec of connected()) {
    const cap = (rec.info.capabilities && rec.info.capabilities.brightness) || { min: 0, max: 255 };
    const step = Math.max(1, Math.round((cap.max - cap.min) / 10));
    const cur = rec.state.brightness != null ? rec.state.brightness : cap.max;
    const next = Math.max(cap.min, Math.min(cap.max, cur + dir * step));
    dm.setState(rec.id, { brightness: next }).catch(() => {});
  }
}

function nextEffect() {
  for (const rec of connected()) {
    const effects = ((rec.info.capabilities && rec.info.capabilities.effects) || []).filter((e) => !/^off$/i.test(e.name));
    if (!effects.length) continue;
    const idx = effects.findIndex((e) => e.id === rec.state.effect);
    const nxt = effects[(idx + 1) % effects.length];
    dm.setState(rec.id, { effect: nxt.id }).catch(() => {});
  }
  send('fx:stop', { restore: false });
}

// ---------------- profiles ----------------
function newId() {
  return crypto.randomBytes(6).toString('hex');
}

function snapshotLighting() {
  const lighting = {};
  for (const rec of connected()) lighting[rec.key] = { ...rec.state };
  return lighting;
}

async function applyProfile(id, reason = 'manual') {
  const p = profiles().find((x) => x.id === id);
  if (!p) throw new Error('Profile not found');
  send('fx:stop', { restore: false });
  if (lightsOff && reason !== 'auto' && reason !== 'schedule') await setLightsOff(false, 'profile');
  let applied = 0;
  for (const rec of connected()) {
    let st = p.lighting && p.lighting[rec.key];
    if (!st && p.lighting) {
      const sameDriver = Object.keys(p.lighting).find((k) => k.split(':')[0] === rec.driverId);
      if (sameDriver) st = p.lighting[sameDriver];
    }
    if (!st) continue;
    applied++;
    if (lightsOff) lightsOff.saved[rec.id] = { ...rec.state, ...sanitizeState(st) };
    else dm.setState(rec.id, st).catch(() => {});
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
function startPowerWatch() {
  powerMonitor.on('lock-screen', () => { if (settings().offOnLock) setLightsOff(true, 'lock'); });
  powerMonitor.on('unlock-screen', () => { if (lightsOff && lightsOff.reason === 'lock') setLightsOff(false, 'unlock'); });
  powerMonitor.on('suspend', () => { if (settings().offOnLock) setLightsOff(true, 'lock'); });
  powerMonitor.on('resume', () => setTimeout(() => dm.poll(), 1500));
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
      preDim[rec.id] = rec.state.brightness;
      const target = Math.round((max * pctv) / 100);
      if (rec.state.brightness == null || rec.state.brightness > target) dm.setState(rec.id, { brightness: target }).catch(() => {});
    }
    toast('info', `Night schedule: brightness dimmed to ${pctv}%`);
  } else if (preDim) {
    restoreDim();
  }
}
function restoreDim() {
  for (const rec of connected()) {
    if (preDim && preDim[rec.id] != null) dm.setState(rec.id, { brightness: preDim[rec.id] }).catch(() => {});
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
  handle('device:setState', async (id, partial) => {
    if (lightsOff) await setLightsOff(false, 'user');
    const r = await dm.setState(id, partial, { silent: true });
    if (r && r.ok === false) throw new Error(r.error);
    return true;
  });
  ipcMain.on('device:setStateFast', (_e, id, partial) => {
    if (lightsOff) return;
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
    if (lightsOff) return;
    dm.setPerKey(id, colors);
  });
  handle('device:save', async (id) => {
    const rec = dm.get(id);
    if (!rec) throw new Error('Device not connected');
    if (!rec.info.capabilities || !rec.info.capabilities.save) throw new Error('This keyboard does not support saving');
    await dm.call(id, 'save');
    return true;
  });
  handle('device:reset', async (id) => {
    const rec = dm.get(id);
    if (!rec) throw new Error('Device not connected');
    if (!rec.initialState) throw new Error('No initial state recorded');
    await dm.setState(id, rec.initialState);
    return { ...rec.state };
  });

  handle('settings:get', () => settings());
  handle('settings:set', (patch) => {
    const before = JSON.stringify(settings().hotkeys) + settings().hotkeysEnabled;
    const prevLogin = settings().startWithWindows;
    stores.settings.data = deepMerge(settings(), patch || {});
    if (patch && Array.isArray(patch.appRules)) stores.settings.data.appRules = patch.appRules;
    stores.settings.save();
    let failedHotkeys = [];
    if (JSON.stringify(settings().hotkeys) + settings().hotkeysEnabled !== before) failedHotkeys = registerHotkeys();
    if (settings().startWithWindows !== prevLogin) applyLoginItem();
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
    fs.writeFileSync(r.filePath, JSON.stringify({ app: 'KeyGlow', format: 1, profiles: list }, null, 2));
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
      parsed = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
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
  dm.on('changed', () => { send('devices:changed', dm.list()); refreshTrayMenu(); });
  dm.on('connected', (d) => {
    toast('success', `${d.name} connected`);
    if (lightsOff) dm.setState(d.id, { brightness: 0 }).catch(() => {});
  });
  dm.on('disconnected', (d) => toast('warn', `${d.name || 'Keyboard'} disconnected`));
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
});

app.on('second-instance', () => showWindow());
app.on('window-all-closed', () => {
  if (!tray || !settings().closeToTray) { quitting = true; app.quit(); }
});
app.on('before-quit', () => { quitting = true; });
app.on('will-quit', (e) => {
  globalShortcut.unregisterAll();
  fg.stop();
  clearInterval(idleTimer);
  clearInterval(scheduleTimer);
  if (stores) { stores.settings.flush(); stores.profiles.flush(); }
  if (!dm._stopped) {
    dm._stopped = true;
    e.preventDefault();
    Promise.race([dm.stop(), new Promise((r) => setTimeout(r, 1500))]).finally(() => app.quit());
  }
});

module.exports = { DEFAULT_SETTINGS };
