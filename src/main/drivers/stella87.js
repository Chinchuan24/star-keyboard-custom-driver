'use strict';
// Stars80 2.4G wireless receiver (SONiX 0C45:FEFE, reports itself as "STELLA87") driver.
//
// What the hardware is: PID 0xFEFE is the generic 2.4 GHz receiver used by a family of
// SONiX-based boards (AJAZZ MK87 / AK980 PRO, AULA MINI60 HE PRO, EWEADN Smart875, ...).
// Their vendor protocol ("AA/55" frames) is documented by independent reverse-engineering
// projects (github.com/w32394045-dotcom/ajazz-mk87 docs/protocol.md + lighting.md,
// s0ng1v/Octans issue #143, nieruuu19/Aether-HE protocol_mini60.py):
//
//   request  (report id 0 + N bytes): AA cmd len addrLo addrHi 00 last 00 data...
//   reply                            : 55 cmd len addrLo addrHi .. .. .. data...
//   N = 32 on the 2.4 GHz receiver (usage page FF60, MI_03), 64 on the wired board (FF68).
//
//   0x10 GET_DEVICE_INFO   0x13 GET_LED_EFFECT (16 B)   0x23 SET_LED_EFFECT (16 B)
//   LED block: [0]=mode [1..3]=R,G,B [4]=0xFF [5..7]=2nd colour [8]=colourMode(0 single,1 multi)
//              [9]=brightness 1..6 (1 = off) [10]=speed 1..6 [11]=direction [12]=type
//              [13]=0 [14]=0xAA [15]=0x55
//
// The receiver's other FF60 interface (MI_04, 64-byte reports) is a different, unidentified
// protocol (it answers everything with "0F 01 xx sum" NACKs) and is NOT used.
// Command 0x0F is SET_FACTORY_RESET and 0x4F / 0x80..0x86 are flash / OTA: this driver only
// ever emits 0x10, 0x13 and 0x23 (see ALLOWED_CMDS).
//
// Live status on the user's PC: the receiver accepts writes on MI_03 but no 0x55 reply has
// ever been observed, even with the keyboard on, awake and in 2.4G mode, and even with the
// exact paged frames the vendor web driver sends (Aether-HE WIRELESS_CONTROL_PATH.md). Aether-HE
// hit the identical "MI_03 black hole" with hidapi on the same receiver (its MI_04 also answers
// `0F 01 01 11`), while WebHID in the vendor page does get replies; the cause is unknown. So capabilities are only
// advertised after a probe gets a valid reply; otherwise protocol = 'unsupported' and the UI
// can show "detected, not controllable yet". Call reprobe() (e.g. after the user presses a
// key on the board) to try again.
//
// Cost: open() probes ONCE with a hard 300 ms budget; nothing is ever polled in the background
// and the probe is only repeated on an explicit reprobe(). All HID I/O is HIDAsync (off the
// main thread).

let HID = null;
try { HID = require('node-hid'); } catch (_) { /* resolved lazily in open() */ }

const VID = 0x0c45;
const PID_DONGLE = 0xfefe;

const CMD_GET_DEVICE_INFO = 0x10;
const CMD_GET_LED_EFFECT = 0x13;
const CMD_SET_LED_EFFECT = 0x23;
const ALLOWED_CMDS = new Set([CMD_GET_DEVICE_INFO, CMD_GET_LED_EFFECT, CMD_SET_LED_EFFECT]);

// Mode ids/names from the AJAZZ MK87 lighting docs (same firmware family). 0 = off.
const EFFECTS = [
  { id: 0, name: 'Off' },
  { id: 1, name: 'Static' },
  { id: 2, name: 'Single Key On (reactive)' },
  { id: 3, name: 'Single Key Off (reactive)' },
  { id: 4, name: 'Starlight' },
  { id: 5, name: 'Snowfall' },
  { id: 6, name: 'Blooming' },
  { id: 7, name: 'Breathing' },
  { id: 8, name: 'Spectrum Cycle' },
  { id: 9, name: 'Fountain' },
  { id: 10, name: 'Crosswise' },
  { id: 11, name: 'Wave' },
  { id: 12, name: 'Winding Path' },
  { id: 13, name: 'Hair Trigger (reactive)' },
  { id: 14, name: 'Double Strike (reactive)' },
  { id: 15, name: 'Ripple (reactive)' },
  { id: 16, name: 'Flowing Stream' },
  { id: 17, name: 'Mountain Ranges' },
  { id: 18, name: 'Slanting Rain' },
  { id: 19, name: 'Shuttle' },
];
const REACTIVE = [2, 3, 13, 14, 15];

// Device brightness level -> approximate PWM (from on-device measurement in the MK87 docs).
const BRIGHT_LEVELS = [null, 0, 49, 97, 143, 191, 255]; // index = device level 1..6

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OPEN_PROBE_BUDGET_MS = 300;   // total time open() may spend probing
const REPROBE_BUDGET_MS = 1000;     // explicit reprobe() (user action)
const CLOSE_TIMEOUT_MS = 1000;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function rgbToHs(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
  }
  const s = max ? d / max : 0;
  return { hue: Math.round((h / 360) * 255) & 255, sat: Math.round(s * 255) };
}

function hsToRgb(hue, sat) {
  const h = (hue / 255) * 360;
  const s = sat / 255;
  const c = s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = 1 - c;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [r, g, b].map((v) => Math.round((v + m) * 255));
}

class Stella87Driver {
  static id = 'stella87';
  // Optional hint for the device manager's quick (VID/PID-filtered) scans.
  static knownIds = [[VID, PID_DONGLE]];

  static match(d) {
    if (!d || d.vendorId !== VID) return false;
    // 2.4 GHz receiver: the 32-byte FF60 collection on interface 3 (MI_04 is also FF60 but
    // speaks something else, so pin the interface number).
    if (d.productId === PID_DONGLE) return d.usagePage === 0xff60 && d.interface === 3;
    // Wired STELLA87 (PID unknown): same protocol on the 64-byte FF68 collection.
    return /stella\s*87/i.test(d.product || '') && d.usagePage === 0xff68;
  }

  // opts.blind: test-only. Send SET_LED_EFFECT without needing replies (this receiver accepts
  // writes on MI_03 but has never returned a reply to hidapi). Never used by the app.
  constructor(hidDevice, opts = {}) {
    this.dev = hidDevice;
    this.blind = !!opts.blind;
    this.payloadLen = hidDevice.productId === PID_DONGLE ? 32 : 64;
    this.hid = null;
    this.live = false;          // a valid 0x55 reply has been seen
    this.ledBlock = null;       // last known 16-byte LED block
    this.devInfo = null;
    this.busy = Promise.resolve();
    this.pending = null;        // coalesced setState partial
    this.flushing = false;
    this.lastWrite = 0;
  }

  // ---- lifecycle -------------------------------------------------------------------------
  async open() {
    if (!HID) HID = require('node-hid');
    try {
      this.hid = await HID.HIDAsync.open(this.dev.path);
    } catch (e) {
      throw new Error(`STELLA87: cannot open receiver HID interface (${e.message})`);
    }
    this.hid.on('error', () => { this.live = false; });
    await this._probe(OPEN_PROBE_BUDGET_MS);
  }

  async close() {
    const h = this.hid;
    this.hid = null;
    this.live = false;
    if (!h) return;
    let t;
    await Promise.race([
      Promise.resolve().then(() => h.close()).catch(() => { /* unplugged */ }),
      new Promise((r) => { t = setTimeout(r, CLOSE_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(t));
  }

  // Explicit re-probe (e.g. after the user presses a key on the board). Returns true if it answered.
  async reprobe({ budgetMs = REPROBE_BUDGET_MS } = {}) {
    return this._probe(budgetMs);
  }

  // One GET_DEVICE_INFO (+ GET_LED_EFFECT if it answered), all within budgetMs, no retries.
  async _probe(budgetMs) {
    const deadline = Date.now() + budgetMs;
    const left = () => deadline - Date.now();
    const info = await this._request(CMD_GET_DEVICE_INFO, 24, { timeout: Math.max(20, left()), retries: 0, drainMax: 2 }).catch(() => null);
    if (info && left() > 20) {
      this.devInfo = info;
      const led = await this._request(CMD_GET_LED_EFFECT, 16, { timeout: left(), retries: 0, drainMax: 2 }).catch(() => null);
      if (led) { this.ledBlock = led.slice(0, 16); this.live = true; return true; }
    }
    this.live = false;
    return false;
  }

  getInfo() {
    const base = {
      name: 'Stars80 wireless receiver',
      vendorId: this.dev.vendorId,
      productId: this.dev.productId,
      firmware: this.dev.release != null ? `0x${this.dev.release.toString(16).padStart(4, '0')}` : 'unknown',
    };
    if (!this.live) {
      return {
        ...base,
        protocol: 'idle (keyboard is on the cable - lighting is controlled through the wired Stars80 entry)',
        capabilities: { effects: [], brightness: null, speed: null, color: false, perKey: false, save: false, reactiveEffects: [], softwareEffects: false },
      };
    }
    return {
      ...base,
      protocol: `SONiX AA/55 vendor (${this.payloadLen === 32 ? '2.4G' : 'USB'})`,
      capabilities: {
        effects: EFFECTS,
        brightness: { min: 0, max: 255 },  // quantised to 6 device levels
        speed: { min: 0, max: 255 },       // quantised to 6 device levels
        color: true,
        perKey: false,
        save: true,                        // firmware stores SET_LED_EFFECT itself
        reactiveEffects: REACTIVE,
        softwareEffects: false,            // every set may hit flash: don't stream
      },
    };
  }

  // ---- state -----------------------------------------------------------------------------
  _blockToState(b) {
    const lvl = clamp(b[9] || 1, 1, 6);
    const spd = clamp(b[10] || 1, 1, 6);
    const hs = b[8] === 1 ? { hue: 0, sat: 0 } : rgbToHs(b[1], b[2], b[3]);
    return {
      effect: b[0],
      brightness: b[0] === 0 ? 0 : BRIGHT_LEVELS[lvl],
      speed: Math.round(((spd - 1) / 5) * 255),
      hue: hs.hue,
      sat: hs.sat,
    };
  }

  async getState() {
    this._checkLive();
    if (!this.live) return this._blockToState(this.ledBlock || this._defaultBlock()); // blind: cached
    const led = await this._request(CMD_GET_LED_EFFECT, 16);
    this.ledBlock = led.slice(0, 16);
    return this._blockToState(this.ledBlock);
  }

  // Coalescing, serialized writer: callers may fire this ~30x/s; only the newest merged
  // state is sent, at most one write in flight, at most one every 40 ms.
  async setState(partial) {
    this._checkLive();
    this.pending = { ...(this.pending || {}), ...partial };
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.pending) {
        const wait = 40 - (Date.now() - this.lastWrite);
        if (wait > 0) await sleep(wait);
        const p = this.pending;
        this.pending = null;
        await this._writeBlock(this._applyPartial(this.ledBlock || this._defaultBlock(), p));
        this.lastWrite = Date.now();
      }
    } finally {
      this.flushing = false;
    }
  }

  async save() {
    this._checkLive();
    // No separate commit command in this protocol: SET_LED_EFFECT is stored by the firmware.
    // Re-send the current block so the last state is definitely the stored one.
    if (this.ledBlock) await this._writeBlock(this.ledBlock);
  }

  // Raw helpers (used by the test script for exact restore).
  async readRawLedBlock() { this._checkLive(); const b = await this._request(CMD_GET_LED_EFFECT, 16); this.ledBlock = b.slice(0, 16); return Buffer.from(this.ledBlock); }
  async writeRawLedBlock(block) { this._checkLive(); await this._writeBlock(Buffer.from(block)); }

  _defaultBlock() {
    return Buffer.from([1, 255, 255, 255, 255, 0, 0, 0, 1, 5, 3, 0, 0, 0, 0xaa, 0x55]);
  }

  _applyPartial(block, p) {
    const b = Buffer.from(block);
    if (p.effect !== undefined) {
      const id = clamp(Math.round(p.effect), 0, 255);
      if (!EFFECTS.some((e) => e.id === id)) throw new Error(`STELLA87: unknown effect id ${id}`);
      if (b[0] !== id) b[11] = id === 10 ? 3 : 0; // firmware default direction per mode
      b[0] = id;
    }
    if (p.brightness !== undefined) {
      const v = clamp(Math.round(p.brightness), 0, 255);
      // 0 -> level 1 (LEDs off); otherwise nearest of levels 2..6
      let lvl = 1;
      if (v > 0) {
        lvl = 2;
        for (let l = 2; l <= 6; l++) if (Math.abs(BRIGHT_LEVELS[l] - v) < Math.abs(BRIGHT_LEVELS[lvl] - v)) lvl = l;
      }
      b[9] = lvl;
    }
    if (p.speed !== undefined) b[10] = 1 + Math.round((clamp(p.speed, 0, 255) / 255) * 5);
    if (p.hue !== undefined || p.sat !== undefined) {
      const cur = b[8] === 1 ? { hue: 0, sat: 255 } : rgbToHs(b[1], b[2], b[3]);
      const hue = p.hue !== undefined ? clamp(Math.round(p.hue), 0, 255) : cur.hue;
      const sat = p.sat !== undefined ? clamp(Math.round(p.sat), 0, 255) : cur.sat;
      const [r, g, bl] = hsToRgb(hue, sat);
      b[1] = r; b[2] = g; b[3] = bl;
      b[8] = 0; // single-colour mode so the chosen colour is used
    }
    b[4] = 0xff; b[13] = 0; b[14] = 0xaa; b[15] = 0x55;
    return b;
  }

  async _writeBlock(block) {
    if (block.length !== 16 || block[14] !== 0xaa || block[15] !== 0x55) throw new Error('STELLA87: refusing malformed LED block');
    await this._request(CMD_SET_LED_EFFECT, 16, { data: block, noReply: this.blind && !this.live });
    this.ledBlock = Buffer.from(block);
  }

  _checkLive() {
    if (!this.hid) throw new Error('STELLA87 is not open');
    if (!this.live && !this.blind) throw new Error('The Stars80 is not answering through its 2.4G receiver. If it is on the cable, use the wired Stars80 entry instead.');
  }

  // ---- transport -------------------------------------------------------------------------
  _request(cmd, len, opts) {
    const run = this.busy.then(() => this._transact(cmd, len, opts || {}));
    this.busy = run.catch(() => {});
    return run;
  }

  async _transact(cmd, len, { data = null, timeout = 500, retries = 1, noReply = false, drainMax = 8 } = {}) {
    if (!ALLOWED_CMDS.has(cmd)) throw new Error(`STELLA87: command 0x${cmd.toString(16)} is not allowed`);
    if (!this.hid) throw new Error('STELLA87 is not open');
    const chunk = this.payloadLen - 8;
    if (len > chunk) throw new Error('STELLA87: multi-packet transfers not implemented');
    const pkt = Buffer.alloc(this.payloadLen);
    pkt[0] = 0xaa; pkt[1] = cmd; pkt[2] = len; pkt[3] = 0; pkt[4] = 0; pkt[5] = 0; pkt[6] = 1; pkt[7] = 0;
    if (data) Buffer.from(data).copy(pkt, 8, 0, len);
    const report = [0, ...pkt];

    for (let attempt = 0; attempt <= retries; attempt++) {
      await this._drain(drainMax);
      try {
        await this.hid.write(report);
      } catch (e) {
        this.live = false;
        throw new Error(`STELLA87: write failed (${e.message})`);
      }
      if (noReply) return Buffer.alloc(len);
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        let r;
        try { r = await this._read(Math.max(1, deadline - Date.now())); } catch (e) { this.live = false; throw new Error(`STELLA87: read failed (${e.message})`); }
        if (!r || !r.length) continue;
        const b = Buffer.from(r);
        const off = b[0] === 0 && b[1] === 0x55 ? 1 : 0; // tolerate a leading report id
        if (b[off] === 0x55 && b[off + 1] === cmd) return b.subarray(off + 8, off + 8 + len);
        // anything else (0x55 FC xx notifications, NACKs) is ignored
      }
    }
    throw new Error(`STELLA87: no reply to command 0x${cmd.toString(16)} (keyboard asleep or out of range?)`);
  }

  async _read(ms) {
    const h = this.hid;
    if (!h) throw new Error('closed');
    return h.read(Math.min(ms, 100)); // HIDAsync: runs on a worker thread
  }

  async _drain(max = 8) {
    for (let i = 0; i < max; i++) {
      let r = null;
      try { r = await this._read(1); } catch (_) { return; }
      if (!r || !r.length) return;
    }
  }
}

module.exports = Stella87Driver;
