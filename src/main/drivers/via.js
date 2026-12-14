'use strict';
// VIA / QMK lighting driver (RGB Matrix, RGBLight, and VIA v2 legacy lighting).
// Talks to the raw HID interface (usagePage 0xFF60, usage 0x61). Only lighting commands
// are ever sent: protocol version (0x01) and custom get/set/save (0x08/0x07/0x09).
// Never sends bootloader, EEPROM-reset or keymap commands.

const VIA_USAGE_PAGE = 0xff60;
const VIA_USAGE = 0x61;
const STELLA_VENDOR_ID = 0x0c45; // handled by another driver

const CMD = { PROTOCOL: 0x01, SET: 0x07, GET: 0x08, SAVE: 0x09 };
const UNHANDLED = 0xff;
const REPORT_LEN = 32; // payload; written with a leading report id 0x00 (33 bytes)
const READ_TIMEOUT_MS = 500;
const CLOSE_TIMEOUT_MS = 1000;
const MIN_PROTOCOL = 9; // VIA v3 custom channels
const PROBE_MAX = 64;

// VIA v3 custom channels.
const CHANNEL_RGBLIGHT = 2;
const CHANNEL_RGB_MATRIX = 3;
// Value ids inside a channel (same layout for rgblight and rgb_matrix).
const CHANNEL_IDS = { brightness: 1, effect: 2, speed: 3, color: 4 };
// VIA v2 legacy lighting ids (no channel byte).
const LEGACY_IDS = { brightness: 0x80, effect: 0x81, speed: 0x82, color: 0x83 };

// Friendly names for boards we know.
const KNOWN_NAMES = { '342d:e401': 'Stars80' };

// Standard QMK RGB Matrix effect order. Boards compile a subset and VIA renumbers sequentially,
// so these names are a best guess unless the probed effect count matches the full list.
const MATRIX_EFFECTS = [
  'Solid Color', 'Alphas Mods', 'Gradient Up/Down', 'Gradient Left/Right', 'Breathing',
  'Band Saturation', 'Band Value', 'Band Pinwheel Saturation', 'Band Pinwheel Value',
  'Band Spiral Saturation', 'Band Spiral Value', 'Cycle All', 'Cycle Left/Right', 'Cycle Up/Down',
  'Rainbow Moving Chevron', 'Cycle Out/In', 'Cycle Out/In Dual', 'Cycle Pinwheel', 'Cycle Spiral',
  'Dual Beacon', 'Rainbow Beacon', 'Rainbow Pinwheels', 'Flower Blooming', 'Raindrops',
  'Jellybean Raindrops', 'Hue Breathing', 'Hue Pendulum', 'Hue Wave', 'Pixel Fractal', 'Pixel Flow',
  'Pixel Rain', 'Typing Heatmap', 'Digital Rain', 'Solid Reactive Simple', 'Solid Reactive',
  'Solid Reactive Wide', 'Solid Reactive Multiwide', 'Solid Reactive Cross',
  'Solid Reactive Multicross', 'Solid Reactive Nexus', 'Solid Reactive Multinexus', 'Splash',
  'Multisplash', 'Solid Splash', 'Solid Multisplash',
];
const MATRIX_FULL_COUNT = MATRIX_EFFECTS.length; // 45

// VIA's RGBLight mode order (rgblight_mode numbering).
const RGBLIGHT_EFFECTS = (() => {
  const out = ['Static Light'];
  const series = (name, n) => { for (let i = 1; i <= n; i++) out.push(`${name} ${i}`); };
  series('Breathing', 4); series('Rainbow Mood', 3); series('Rainbow Swirl', 6); series('Snake', 6);
  series('Knight', 3); out.push('Christmas'); series('Static Gradient', 10);
  out.push('RGB Test', 'Alternating'); series('Twinkle', 6);
  return out;
})();

const REACTIVE_RE = /reactive|splash|nexus|heatmap|digital rain/i;

const hex = (n) => '0x' + n.toString(16).padStart(2, '0');
const clampByte = (v, label) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) throw new Error(`Invalid ${label} value: ${v}`);
  return Math.max(0, Math.min(255, n));
};

class ViaDriver {
  static id = 'via';
  // Optional hint for the device manager's quick (VID/PID-filtered) scans.
  static knownIds = [[0x342d, 0xe401]];

  static match(hidDevice) {
    return !!hidDevice
      && hidDevice.usagePage === VIA_USAGE_PAGE
      && hidDevice.usage === VIA_USAGE
      && hidDevice.vendorId !== STELLA_VENDOR_ID;
  }

  constructor(hidDevice) {
    this.dev = hidDevice;
    this.hid = null;
    this.opened = false;
    this.onDisconnect = null; // optional callback(error) when the device goes away
    this.protocolVersion = 0;
    this.link = null;         // { kind: 'channel'|'legacy', channel, ids, label }
    this.effects = [];        // [{ id, name }]
    this.effectNames = MATRIX_EFFECTS;
    this.namesExact = false;
    this.cache = { effect: 0, brightness: 0, speed: 0, hue: 0, sat: 0 };
    this._chain = Promise.resolve();
    this._waiter = null;
    this._pending = {};
    this._pendingPromise = null;
    this._openGen = 0;
  }

  // ---------- lifecycle ----------

  // All HID I/O goes through node-hid's HIDAsync (open/write/read/close run off the main thread).
  async open() {
    if (this.opened) return;
    const HID = require('node-hid');
    const gen = ++this._openGen;
    let h;
    try {
      h = await HID.HIDAsync.open(this.dev.path);
    } catch (e) {
      throw new Error(`Could not open keyboard HID interface: ${e.message}`);
    }
    if (gen !== this._openGen) { // close() was called while opening
      this._closeHandle(h);
      throw new Error('Keyboard closed while opening');
    }
    this.hid = h;
    h.on('data', (buf) => { if (this.hid === h) this._onData(buf); });
    h.on('error', (e) => { if (this.hid === h) this._fail(e); });
    this.opened = true;
    try {
      await this._enqueue(async () => {
        await this._handshake();
        await this._probeEffects();
        await this._readState();
      });
    } catch (e) {
      await this.close();
      throw e;
    }
  }

  // Never hangs: the native close is given CLOSE_TIMEOUT_MS, then abandoned.
  async close() {
    this._openGen++;
    this.opened = false;
    this._rejectWaiter(new Error('Keyboard closed'));
    const h = this.hid;
    this.hid = null;
    if (h) await this._closeHandle(h);
  }

  _closeHandle(h) {
    try { h.on('error', () => {}); } catch { /* ignore */ }
    let t;
    return Promise.race([
      Promise.resolve().then(() => h.close()).catch(() => {}),
      new Promise((r) => { t = setTimeout(r, CLOSE_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(t));
  }

  getInfo() {
    const d = this.dev;
    const key = `${(d.vendorId || 0).toString(16).padStart(4, '0')}:${(d.productId || 0).toString(16).padStart(4, '0')}`;
    const rel = d.release;
    return {
      name: KNOWN_NAMES[key] || d.product || 'VIA Keyboard',
      vendorId: d.vendorId,
      productId: d.productId,
      protocol: `VIA v${this.protocolVersion}`,
      firmware: typeof rel === 'number' ? `${rel >> 8}.${(rel & 0xff).toString(16).padStart(2, '0')}` : 'unknown',
      lighting: this.link ? this.link.label : 'unknown',
      effectNamesExact: this.namesExact,
      capabilities: {
        effects: this.effects.map((e) => ({ ...e })),
        brightness: { min: 0, max: 255 },
        speed: { min: 0, max: 255 },
        color: true,
        perKey: false,
        save: true,
        reactiveEffects: this.effects.filter((e) => REACTIVE_RE.test(e.name)).map((e) => e.id),
      },
    };
  }

  // ---------- public state API ----------

  async getState() {
    this._check();
    return this._enqueue(() => this._readState());
  }

  // Coalesced: concurrent callers share one flush that sends only the latest values.
  setState(partial) {
    try {
      this._check();
      const p = partial || {};
      const clean = {};
      for (const k of ['effect', 'brightness', 'speed', 'hue', 'sat']) {
        if (p[k] === undefined) continue;
        clean[k] = clampByte(p[k], k);
      }
      if (clean.effect !== undefined && this.effects.length && !this.effects.some((e) => e.id === clean.effect)) {
        throw new Error(`Effect ${clean.effect} is not supported by this keyboard`);
      }
      Object.assign(this._pending, clean);
    } catch (e) {
      return Promise.reject(e);
    }
    if (!this._pendingPromise) {
      this._pendingPromise = this._enqueue(async () => {
        const batch = this._pending;
        this._pending = {};
        this._pendingPromise = null;
        await this._apply(batch);
      });
    }
    return this._pendingPromise;
  }

  async save() {
    this._check();
    await this._enqueue(async () => {
      const req = [CMD.SAVE, ...(this.link.kind === 'channel' ? [this.link.channel] : [])];
      this._expectOk(await this._xfer(req), 'save');
    });
  }

  // ---------- internals: queue / transport ----------

  _check() {
    if (!this.opened || !this.hid) throw new Error('Keyboard is not connected');
  }

  _enqueue(fn) {
    const p = this._chain.then(() => { this._check(); return fn(); });
    this._chain = p.catch(() => {});
    return p;
  }

  _onData(buf) {
    const w = this._waiter;
    if (!w) return;
    const r = Array.from(buf);
    if (r[0] === UNHANDLED || w.prefix.every((b, i) => r[i] === b)) {
      this._waiter = null;
      clearTimeout(w.timer);
      w.resolve(r);
    }
  }

  _rejectWaiter(err) {
    const w = this._waiter;
    if (!w) return;
    this._waiter = null;
    clearTimeout(w.timer);
    w.reject(err);
  }

  _fail(e) {
    const err = new Error(`Keyboard disconnected: ${e && e.message ? e.message : e}`);
    const wasOpen = this.opened;
    this._rejectWaiter(err);
    this.close();
    if (wasOpen && typeof this.onDisconnect === 'function') {
      try { this.onDisconnect(err); } catch { /* ignore */ }
    }
  }

  // One request/reply round trip. Reply must echo the first `prefixLen` request bytes (or be 0xFF).
  _xfer(req, prefixLen = req.length) {
    return new Promise((resolve, reject) => {
      if (!this.hid) { reject(new Error('Keyboard is not connected')); return; }
      const timer = setTimeout(() => {
        if (this._waiter && this._waiter.timer === timer) this._waiter = null;
        reject(new Error(`Keyboard did not reply to VIA command ${hex(req[0])} within ${READ_TIMEOUT_MS} ms`));
      }, READ_TIMEOUT_MS);
      this._waiter = { prefix: req.slice(0, prefixLen), timer, resolve, reject };
      const out = new Array(REPORT_LEN + 1).fill(0);
      req.forEach((b, i) => { out[i + 1] = b; });
      const h = this.hid;
      Promise.resolve().then(() => h.write(out)).catch((e) => {
        // _fail rejects the waiter (this request) with a "Keyboard disconnected" error.
        if (this.hid === h) this._fail(e);
        else this._rejectWaiter(new Error(`Keyboard disconnected: ${e && e.message ? e.message : e}`));
      });
    });
  }

  _expectOk(reply, what) {
    if (reply[0] === UNHANDLED) throw new Error(`Keyboard rejected the ${what} command (unhandled by firmware)`);
    return reply;
  }

  _head(field) {
    return this.link.kind === 'channel' ? [this.link.channel, this.link.ids[field]] : [this.link.ids[field]];
  }

  async _getValue(field) {
    const head = this._head(field);
    const r = this._expectOk(await this._xfer([CMD.GET, ...head], 1 + head.length), `get ${field}`);
    return [r[1 + head.length], r[2 + head.length]];
  }

  async _setValue(field, ...vals) {
    const head = this._head(field);
    this._expectOk(await this._xfer([CMD.SET, ...head, ...vals], 1 + head.length), `set ${field}`);
  }

  // ---------- internals: setup ----------

  async _handshake() {
    const r = await this._xfer([CMD.PROTOCOL], 1);
    this.protocolVersion = r[0] === CMD.PROTOCOL ? (r[1] << 8) | r[2] : 0;
    if (!this.protocolVersion) throw new Error('Keyboard did not answer the VIA protocol version request');

    if (this.protocolVersion >= MIN_PROTOCOL) {
      for (const [channel, label, names] of [
        [CHANNEL_RGB_MATRIX, 'RGB Matrix (channel 3)', MATRIX_EFFECTS],
        [CHANNEL_RGBLIGHT, 'RGBLight (channel 2)', RGBLIGHT_EFFECTS],
      ]) {
        const r2 = await this._xfer([CMD.GET, channel, CHANNEL_IDS.brightness], 3);
        if (r2[0] === CMD.GET && r2[1] === channel) {
          this.link = { kind: 'channel', channel, ids: CHANNEL_IDS, label };
          this.effectNames = names;
          return;
        }
      }
      throw new Error(`VIA v${this.protocolVersion} keyboard exposes no RGB lighting channel (tried 3 and 2)`);
    }

    // Older VIA (v2 era): legacy lighting ids, no channel byte.
    const r3 = await this._xfer([CMD.GET, LEGACY_IDS.brightness], 2);
    if (r3[0] === CMD.GET && r3[1] === LEGACY_IDS.brightness) {
      this.link = { kind: 'legacy', channel: null, ids: LEGACY_IDS, label: 'Legacy VIA lighting' };
      this.effectNames = MATRIX_EFFECTS;
      return;
    }
    throw new Error(`VIA v${this.protocolVersion} keyboard has no supported lighting commands`);
  }

  // Find which effect ids the firmware accepts: set id, read back, stop at the first rejected/clamped id.
  async _probeEffects() {
    const original = (await this._getValue('effect'))[0];
    let max = 0;
    let offOk = false;
    try {
      for (let id = 1; id <= PROBE_MAX; id++) {
        await this._setValue('effect', id);
        if ((await this._getValue('effect'))[0] !== id) break;
        max = id;
      }
      await this._setValue('effect', 0);
      offOk = (await this._getValue('effect'))[0] === 0;
    } finally {
      try { await this._setValue('effect', original); } catch { /* reported by the next call */ }
    }
    if (max === 0 && !offOk) throw new Error('Keyboard accepted no lighting effects');
    const nameOf = (id) => this.effectNames[id - 1] || `Effect ${id}`;
    this.effects = [];
    if (offOk) this.effects.push({ id: 0, name: 'Off' });
    for (let id = 1; id <= max; id++) this.effects.push({ id, name: nameOf(id) });
    this.namesExact = this.link.channel !== CHANNEL_RGBLIGHT && max === MATRIX_FULL_COUNT;
  }

  async _readState() {
    const [brightness] = await this._getValue('brightness');
    const [effect] = await this._getValue('effect');
    const [speed] = await this._getValue('speed');
    const [hue, sat] = await this._getValue('color');
    this.cache = { effect, brightness, speed, hue, sat };
    return { ...this.cache };
  }

  async _apply(b) {
    if (b.effect !== undefined) { await this._setValue('effect', b.effect); this.cache.effect = b.effect; }
    // The firmware quantises brightness and reads back slightly lower than what was written, so
    // re-sending a value we just read would dim the keyboard a little every time. Skip no-op writes,
    // read back the real value, and nudge upward until the read-back matches the target.
    if (b.brightness !== undefined && b.brightness !== this.cache.brightness) {
      const target = b.brightness;
      await this._setValue('brightness', target);
      let [actual] = await this._getValue('brightness');
      const settled = () => !this._pending || Object.keys(this._pending).length === 0;
      for (let bump = 1; bump <= 6 && actual < target && target + bump <= 255 && settled(); bump++) {
        await this._setValue('brightness', target + bump);
        [actual] = await this._getValue('brightness');
        if (actual > target) { // overshot: step back to the closest value not above the previous try
          break;
        }
      }
      this.cache.brightness = actual;
    }
    if (b.speed !== undefined) { await this._setValue('speed', b.speed); this.cache.speed = b.speed; }
    if (b.hue !== undefined || b.sat !== undefined) {
      const hue = b.hue !== undefined ? b.hue : this.cache.hue;
      const sat = b.sat !== undefined ? b.sat : this.cache.sat;
      await this._setValue('color', hue, sat);
      this.cache.hue = hue;
      this.cache.sat = sat;
    }
  }
}

module.exports = ViaDriver;
