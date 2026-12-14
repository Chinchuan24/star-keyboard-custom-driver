'use strict';
// Software effects: the app computes a colour ~10-30x/s and streams it with setStateFast (RAM only).
(function () {
  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));

  function solidEffect(caps) {
    const effects = (caps && caps.effects) || [];
    const e = effects.find((x) => /solid|static|single|^colou?r$|^mono/i.test(x.name)) ||
      effects.find((x) => x.id !== 0 && !/off/i.test(x.name));
    return e ? e.id : null;
  }

  function hueLerp(a, b, k) {
    // circular lerp in 0-255 space
    let d = ((b - a + 384) % 256) - 128;
    return (a + d * k + 256) % 256;
  }

  class Engine {
    constructor(api) {
      this.api = api; // { targets(), setFast(id, partial), setPerKey(id, colors), restore(id, state), rate(), opts(kind), cpu(), onFrame(info), onEnd(kind, reason) }
      this.kind = null;
      this.paused = false;
      this.timer = null;
      this.stream = null;
      this.audioCtx = null;
    }

    get running() { return this.kind; }

    async start(kind) {
      await this.stop({ restore: true });
      const targets = this.api.targets();
      if (!targets.length) throw new Error('No keyboard connected');
      if (kind === 'audio') await this._startAudio();
      if (kind === 'screen') await this._startScreen();
      this.prev = targets.map((t) => ({ id: t.id, state: { ...t.state } }));
      this.targets = targets.map((t) => ({
        id: t.id,
        perKey: !!(t.caps && t.caps.perKey),
        solid: solidEffect(t.caps),
        baseBri: t.state.brightness > 10 ? t.state.brightness : 255,
        baseHue: t.state.hue || 0,
        last: {},
      }));
      for (const t of this.targets) if (t.solid != null) this.api.setFast(t.id, { effect: t.solid });
      this.kind = kind;
      this.t0 = performance.now();
      this.s = { level: 0, peak: 0.2, hue: null, sat: 255, val: 1, cpu: 0, cpuAt: 0 };
      this._schedule();
      return true;
    }

    _schedule() {
      clearTimeout(this.timer);
      if (!this.kind) return;
      const rate = clamp(this.api.rate() || 25, 5, 30);
      this.timer = setTimeout(() => { this._tick(); this._schedule(); }, 1000 / rate);
    }

    async _startAudio() {
      let stream;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      } catch (e) {
        throw new Error(`Could not capture system audio: ${e.message}`);
      }
      stream.getVideoTracks().forEach((t) => t.stop());
      if (!stream.getAudioTracks().length) {
        stream.getTracks().forEach((t) => t.stop());
        throw new Error('System audio is not available on this PC');
      }
      this.stream = stream;
      this.audioCtx = new AudioContext();
      const src = this.audioCtx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.smoothingTimeConstant = 0.55;
      src.connect(this.analyser);
      this.bins = new Uint8Array(this.analyser.frequencyBinCount);
    }

    async _startScreen() {
      let stream;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 }, audio: false });
      } catch (e) {
        throw new Error(`Could not capture the screen: ${e.message}`);
      }
      this.stream = stream;
      this.video = document.createElement('video');
      this.video.muted = true;
      this.video.srcObject = stream;
      await this.video.play().catch(() => {});
      this.cap = document.createElement('canvas');
      this.cap.width = 64; this.cap.height = 36;
      this.capCtx = this.cap.getContext('2d', { willReadFrequently: true });
    }

    _tick() {
      const o = this.api.opts(this.kind) || {};
      let out = null;
      const info = { kind: this.kind };
      try {
        if (this.kind === 'audio') out = this._audio(o, info);
        else if (this.kind === 'screen') out = this._screen(o, info);
        else if (this.kind === 'cpu') out = this._cpu(o, info);
        else if (this.kind === 'focus') out = this._focus(o, info);
      } catch (e) {
        console.error('softfx tick', e);
      }
      if (!out) return;
      info.out = out;
      this.api.onFrame(info);
      if (this.paused) return;
      for (const t of this.targets) {
        if (out.perKey && t.perKey) { this.api.setPerKey(t.id, out.perKey); continue; }
        const st = {
          hue: Math.round(out.hue != null ? out.hue : t.baseHue) & 255,
          sat: Math.round(clamp(out.sat == null ? 255 : out.sat, 0, 255)),
          brightness: Math.round(clamp((out.bri == null ? 1 : out.bri) * t.baseBri, 0, 255)),
        };
        const diff = {};
        for (const k in st) if (t.last[k] !== st[k]) diff[k] = st[k];
        if (Object.keys(diff).length) {
          Object.assign(t.last, diff);
          this.api.setFast(t.id, diff);
        }
      }
    }

    _audio(o, info) {
      const a = this.analyser;
      if (!a) return null;
      a.getByteFrequencyData(this.bins);
      const b = this.bins;
      let bass = 0, all = 0;
      for (let i = 1; i < 12; i++) bass += b[i];
      for (let i = 1; i < 220; i++) all += b[i];
      bass /= 11 * 255; all /= 219 * 255;
      const raw = bass * 0.65 + all * 0.35;
      const s = this.s;
      s.peak = Math.max(raw, s.peak * 0.997, 0.08);
      let norm = clamp((raw / s.peak) * ((o.sens || 100) / 100));
      norm = norm * norm;
      s.level = norm > s.level ? s.level + (norm - s.level) * 0.7 : s.level + (norm - s.level) * 0.18;
      info.level = s.level;
      info.bins = b;
      const t0 = this.targets[0];
      const out = { hue: (t0.baseHue + s.level * (o.hueShift || 0)) % 256, sat: 255, bri: 0.08 + 0.92 * s.level };
      if (o.perKey && this.targets.some((t) => t.perKey)) {
        const keys = window.Preview.KEYS;
        out.perKey = keys.map((k) => {
          const band = Math.min(219, 1 + Math.floor(Math.pow(k.cx / 18.25, 1.6) * 200));
          const e = clamp(b[band] / 255 * ((o.sens || 100) / 100));
          return Color.hsvToRgb((t0.baseHue / 255) + e * 0.3, 1, e);
        }).map((c, index) => ({ index, r: c[0], g: c[1], b: c[2] }));
      }
      return out;
    }

    _screen(o, info) {
      if (!this.video || this.video.readyState < 2) return null;
      const c = this.capCtx;
      c.drawImage(this.video, 0, 0, 64, 36);
      const d = c.getImageData(0, 0, 64, 36).data;
      let r = 0, g = 0, b = 0, wsum = 0;
      for (let i = 0; i < d.length; i += 4) {
        const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
        const w = 0.05 + ((mx - mn) / 255) * (mx / 255) * 4;
        r += d[i] * w; g += d[i + 1] * w; b += d[i + 2] * w; wsum += w;
      }
      r /= wsum; g /= wsum; b /= wsum;
      const [h, s, v] = Color.rgbToHsv(r, g, b);
      const k = 1 - (o.smooth || 0) / 100;
      const st = this.s;
      const hue = h * 255;
      st.hue = st.hue == null ? hue : hueLerp(st.hue, hue, k);
      st.sat += (clamp(s * (o.satBoost || 140) / 100) * 255 - st.sat) * k;
      st.val += (Math.max(0.25, v) - st.val) * k;
      info.rgb = Color.devToRgb(st.hue, st.sat, 255 * st.val);
      return { hue: st.hue, sat: st.sat, bri: st.val };
    }

    _cpu(o, info) {
      const st = this.s;
      const now = performance.now();
      if (now - st.cpuAt > 400) {
        st.cpuAt = now;
        this.api.cpu().then((v) => { st.cpuRaw = v; }).catch(() => {});
      }
      const k = 1 - (o.smooth || 0) / 100;
      st.cpu += ((st.cpuRaw || 0) - st.cpu) * Math.max(0.03, k * 0.5);
      info.cpu = st.cpu;
      return { hue: (1 - clamp(st.cpu * 1.15)) * 85, sat: 255, bri: 1 };
    }

    _focus(o, info) {
      const total = (o.minutes || 25) * 60;
      const el = (performance.now() - this.t0) / 1000;
      info.remaining = Math.max(0, total - el);
      if (el < total) {
        const f = el / total;
        return { hue: hueLerp(128, 0, f), sat: 255, bri: 1 };
      }
      const fl = el - total;
      if (fl > 6) {
        setTimeout(() => this.stop({ restore: true, reason: 'done' }), 0);
        return null;
      }
      info.flashing = true;
      return { hue: 0, sat: 255, bri: Math.floor(fl / 0.35) % 2 ? 0.05 : 1 };
    }

    async stop({ restore = true, reason } = {}) {
      const was = this.kind;
      this.kind = null;
      clearTimeout(this.timer);
      if (this.stream) { this.stream.getTracks().forEach((t) => t.stop()); this.stream = null; }
      if (this.audioCtx) { this.audioCtx.close().catch(() => {}); this.audioCtx = null; this.analyser = null; }
      if (this.video) { this.video.srcObject = null; this.video = null; }
      if (was && restore && this.prev) {
        for (const p of this.prev) await this.api.restore(p.id, p.state);
      }
      this.prev = null;
      if (was) this.api.onEnd(was, reason || (restore ? 'stopped' : 'replaced'));
      return was;
    }
  }

  window.SoftFx = { Engine, solidEffect };
})();
