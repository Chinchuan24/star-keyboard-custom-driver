'use strict';
// Device manager: loads drivers, enumerates HID devices, hot-plugs, and serializes/coalesces writes.
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

let HID = null;
let hidLoadError = null;
try {
  HID = require('node-hid');
} catch (e) {
  hidLoadError = e;
}

const DRIVER_DIR = path.join(__dirname, 'drivers');
const STATE_KEYS = ['effect', 'brightness', 'speed', 'hue', 'sat'];
const MOCK = process.env.KEYGLOW_MOCK === '1';

function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms); }),
  ]);
}

function hex4(n) {
  return (Number(n) || 0).toString(16).padStart(4, '0');
}

function sanitizeState(s) {
  const out = {};
  if (!s || typeof s !== 'object') return out;
  for (const k of STATE_KEYS) {
    if (s[k] !== undefined && s[k] !== null && Number.isFinite(Number(s[k]))) {
      out[k] = Math.max(0, Math.min(255, Math.round(Number(s[k]))));
    }
  }
  return out;
}

class DeviceManager extends EventEmitter {
  constructor() {
    super();
    this.drivers = [];          // [{ id, Driver, file }]
    this.driverLoad = [];       // [{ file, ok, id?, error? }]
    this.devices = new Map();   // path -> record
    this.failed = new Map();    // path -> retryAt timestamp
    this.pollTimer = null;
    this.polling = false;
  }

  // ---------- driver loading ----------
  loadDrivers() {
    this.drivers = [];
    this.driverLoad = [];
    let files = [];
    try {
      files = fs.readdirSync(DRIVER_DIR).filter((f) => f.endsWith('.js'));
    } catch (e) {
      this.driverLoad.push({ file: DRIVER_DIR, ok: false, error: `Cannot read drivers dir: ${e.message}` });
      return;
    }
    // mock last so real drivers win if both match (they never should)
    files.sort((a, b) => (a === 'mock.js') - (b === 'mock.js') || a.localeCompare(b));
    // Optional allowlist, e.g. KEYGLOW_DRIVERS=mock or KEYGLOW_DRIVERS=via,stella87
    const only = (process.env.KEYGLOW_DRIVERS || '').split(',').map((s) => s.trim()).filter(Boolean);
    for (const file of files) {
      if (file === 'mock.js' && !MOCK) continue;
      if (only.length && !only.includes(path.basename(file, '.js'))) continue;
      const full = path.join(DRIVER_DIR, file);
      try {
        const Driver = require(full);
        if (typeof Driver !== 'function' || typeof Driver.match !== 'function') {
          throw new Error('module does not export a driver class with static match()');
        }
        const id = Driver.id || path.basename(file, '.js');
        this.drivers.push({ id, Driver, file });
        this.driverLoad.push({ file, ok: true, id });
      } catch (e) {
        this.driverLoad.push({ file, ok: false, error: e && e.message ? e.message : String(e) });
        console.error(`[KeyGlow] driver ${file} failed to load:`, e && e.message);
      }
    }
    console.log('[KeyGlow] drivers:', this.driverLoad.map((d) => `${d.file}=${d.ok ? 'ok' : 'FAIL'}`).join(', ') || '(none)');
  }

  // ---------- enumeration / hot-plug ----------
  start(intervalMs = 2000) {
    if (hidLoadError) {
      this.emit('toast', { type: 'error', msg: `HID unavailable: ${hidLoadError.message}` });
    }
    this.poll();
    this.pollTimer = setInterval(() => this.poll(), intervalMs);
  }

  async stop() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
    const recs = [...this.devices.values()];
    this.devices.clear();
    await Promise.all(recs.map((r) => this._safeClose(r)));
  }

  _enumerate() {
    let list = [];
    if (HID) {
      try {
        list = HID.devices();
      } catch (e) {
        console.error('[KeyGlow] HID.devices() failed:', e.message);
      }
    }
    if (MOCK) {
      const mock = this.drivers.find((d) => d.id === 'mock');
      if (mock && typeof mock.Driver.fakeDevices === 'function') list = list.concat(mock.Driver.fakeDevices());
    }
    return list;
  }

  _matchDriver(hidDevice) {
    for (const d of this.drivers) {
      try {
        if (d.Driver.match(hidDevice)) return d;
      } catch (e) {
        /* a broken match() must not break enumeration */
      }
    }
    return null;
  }

  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const list = this._enumerate();
      const seen = new Set();
      const now = Date.now();
      for (const hd of list) {
        if (!hd || !hd.path) continue;
        const drv = this._matchDriver(hd);
        if (!drv) continue;
        seen.add(hd.path);
        if (this.devices.has(hd.path)) continue;
        const retryAt = this.failed.get(hd.path);
        if (retryAt && retryAt > now) continue;
        await this._connect(hd, drv);
      }
      for (const [p, rec] of [...this.devices]) {
        if (!seen.has(p)) await this._disconnect(rec, 'unplugged');
      }
      for (const p of [...this.failed.keys()]) if (!seen.has(p)) this.failed.delete(p);
    } catch (e) {
      console.error('[KeyGlow] poll error:', e);
    } finally {
      this.polling = false;
    }
  }

  async _connect(hd, drv) {
    let inst;
    const rec = {
      id: hd.path,
      path: hd.path,
      driverId: drv.id,
      key: `${drv.id}:${hex4(hd.vendorId)}:${hex4(hd.productId)}`,
      inst: null,
      info: null,
      state: {},
      initialState: null,
      inFlight: false,
      pending: null,
      lastError: null,
    };
    try {
      inst = new drv.Driver(hd);
      rec.inst = inst;
      await withTimeout(inst.open(), 5000, 'open()');
      rec.info = inst.getInfo();
      let st = {};
      try {
        st = sanitizeState(await withTimeout(inst.getState(), 3000, 'getState()'));
      } catch (e) {
        console.warn(`[KeyGlow] getState failed on ${rec.key}:`, e.message);
      }
      rec.state = st;
      rec.initialState = { ...st };
      this.devices.set(hd.path, rec);
      this.failed.delete(hd.path);
      console.log(`[KeyGlow] connected ${rec.info.name} (${rec.key}) via ${drv.id}`);
      this.emit('connected', this.publicDevice(rec));
      this.emit('changed');
    } catch (e) {
      this.failed.set(hd.path, Date.now() + 10000);
      if (inst) await this._safeClose({ inst });
      const name = hd.product || `${hex4(hd.vendorId)}:${hex4(hd.productId)}`;
      console.error(`[KeyGlow] failed to open ${name}:`, e.message);
      this.emit('toast', { type: 'error', msg: `Could not open ${name}: ${e.message}` });
    }
  }

  async _disconnect(rec, reason) {
    if (!this.devices.has(rec.path)) return;
    this.devices.delete(rec.path);
    rec.pending = null;
    await this._safeClose(rec);
    console.log(`[KeyGlow] disconnected ${rec.info && rec.info.name} (${reason})`);
    this.emit('disconnected', { id: rec.id, name: rec.info && rec.info.name, reason });
    this.emit('changed');
  }

  async _safeClose(rec) {
    try {
      if (rec.inst) await withTimeout(rec.inst.close(), 2000, 'close()');
    } catch (e) {
      /* ignore */
    }
  }

  // ---------- public queries ----------
  publicDevice(rec) {
    const info = rec.info || {};
    return {
      id: rec.id,
      key: rec.key,
      driverId: rec.driverId,
      name: info.name || 'Keyboard',
      vendorId: info.vendorId,
      productId: info.productId,
      protocol: info.protocol || '',
      firmware: info.firmware || '',
      capabilities: info.capabilities || {},
      state: { ...rec.state },
      initialState: rec.initialState ? { ...rec.initialState } : null,
      status: rec.lastError ? 'error' : 'connected',
      lastError: rec.lastError,
    };
  }

  list() {
    return [...this.devices.values()].map((r) => this.publicDevice(r));
  }

  get(id) {
    return this.devices.get(id) || null;
  }

  all() {
    return [...this.devices.values()];
  }

  // ---------- writes (serialized, coalesced) ----------
  setState(id, partial, opts = {}) {
    const rec = this.devices.get(id);
    if (!rec) return Promise.reject(new Error('Device not connected'));
    const clean = sanitizeState(partial);
    if (!Object.keys(clean).length) return Promise.resolve();
    Object.assign(rec.state, clean);
    if (!opts.silent) this.emit('state', { id, state: { ...rec.state } });
    return new Promise((resolve) => {
      if (!rec.pending) rec.pending = { partial: {}, waiters: [] };
      Object.assign(rec.pending.partial, clean);
      rec.pending.waiters.push(resolve);
      this._pump(rec);
    });
  }

  async _pump(rec) {
    if (rec.inFlight || !rec.pending) return;
    const job = rec.pending;
    rec.pending = null;
    rec.inFlight = true;
    let err = null;
    try {
      await withTimeout(rec.inst.setState(job.partial), 2000, 'setState()');
      if (rec.lastError) { rec.lastError = null; this.emit('changed'); }
    } catch (e) {
      err = e;
    }
    rec.inFlight = false;
    job.waiters.forEach((w) => w(err ? { ok: false, error: err.message } : { ok: true }));
    if (err) this._handleWriteError(rec, err);
    if (this.devices.has(rec.path)) this._pump(rec);
  }

  _handleWriteError(rec, err) {
    const msg = err.message || String(err);
    const now = Date.now();
    if (!rec._lastErrToast || now - rec._lastErrToast > 4000) {
      rec._lastErrToast = now;
      this.emit('toast', { type: 'error', msg: `${(rec.info && rec.info.name) || 'Keyboard'}: ${msg}` });
    }
    rec.lastError = msg;
    this.emit('changed');
    // If it vanished, let the next poll disconnect it promptly.
    setTimeout(() => this.poll(), 200);
  }

  async call(id, method, ...args) {
    const rec = this.devices.get(id);
    if (!rec) throw new Error('Device not connected');
    if (typeof rec.inst[method] !== 'function') throw new Error(`Driver does not support ${method}()`);
    // wait for queued writes so e.g. save() persists the latest state
    for (let i = 0; i < 50 && (rec.inFlight || rec.pending); i++) await new Promise((r) => setTimeout(r, 20));
    return withTimeout(rec.inst[method](...args), 5000, `${method}()`);
  }

  // Per-key frames: only the newest frame is kept while one is in flight.
  setPerKey(id, colors) {
    const rec = this.devices.get(id);
    if (!rec || !rec.info || !rec.info.capabilities || !rec.info.capabilities.perKey) return;
    if (typeof rec.inst.setPerKey !== 'function') return;
    rec.perKeyNext = colors;
    if (rec.perKeyBusy) return;
    const run = async () => {
      while (rec.perKeyNext && this.devices.has(rec.path)) {
        const frame = rec.perKeyNext;
        rec.perKeyNext = null;
        rec.perKeyBusy = true;
        try {
          await withTimeout(rec.inst.setPerKey(frame), 2000, 'setPerKey()');
        } catch (e) {
          this._handleWriteError(rec, e);
          rec.perKeyNext = null;
        }
        rec.perKeyBusy = false;
      }
    };
    run();
  }

  async refreshState(id) {
    const rec = this.devices.get(id);
    if (!rec) throw new Error('Device not connected');
    const st = sanitizeState(await withTimeout(rec.inst.getState(), 3000, 'getState()'));
    rec.state = st;
    return st;
  }
}

module.exports = { DeviceManager, sanitizeState, STATE_KEYS };
