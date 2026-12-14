'use strict';
// Live keyboard preview on a single <canvas>. ~30 fps via requestAnimationFrame, paused when hidden.
(function () {
  // Generic 80% TKL layout: [label, width(u), code] ; numbers = gap in units
  const ROWS = [
    [['Esc', 1, 'Escape'], 1, ['F1', 1, 'F1'], ['F2', 1, 'F2'], ['F3', 1, 'F3'], ['F4', 1, 'F4'], 0.5, ['F5', 1, 'F5'], ['F6', 1, 'F6'], ['F7', 1, 'F7'], ['F8', 1, 'F8'], 0.5,
      ['F9', 1, 'F9'], ['F10', 1, 'F10'], ['F11', 1, 'F11'], ['F12', 1, 'F12'], 0.25, ['Prt', 1, 'PrintScreen'], ['Scr', 1, 'ScrollLock'], ['Pse', 1, 'Pause']],
    [['`', 1, 'Backquote'], ...'1234567890'.split('').map((c) => [c, 1, 'Digit' + c]), ['-', 1, 'Minus'], ['=', 1, 'Equal'], ['Bksp', 2, 'Backspace'], 0.25, ['Ins', 1, 'Insert'], ['Hm', 1, 'Home'], ['PgU', 1, 'PageUp']],
    [['Tab', 1.5, 'Tab'], ...'QWERTYUIOP'.split('').map((c) => [c, 1, 'Key' + c]), ['[', 1, 'BracketLeft'], [']', 1, 'BracketRight'], ['\\', 1.5, 'Backslash'], 0.25, ['Del', 1, 'Delete'], ['End', 1, 'End'], ['PgD', 1, 'PageDown']],
    [['Caps', 1.75, 'CapsLock'], ...'ASDFGHJKL'.split('').map((c) => [c, 1, 'Key' + c]), [';', 1, 'Semicolon'], ["'", 1, 'Quote'], ['Enter', 2.25, 'Enter']],
    [['Shift', 2.25, 'ShiftLeft'], ...'ZXCVBNM'.split('').map((c) => [c, 1, 'Key' + c]), [',', 1, 'Comma'], ['.', 1, 'Period'], ['/', 1, 'Slash'], ['Shift', 2.75, 'ShiftRight'], 1.25, ['↑', 1, 'ArrowUp']],
    [['Ctrl', 1.25, 'ControlLeft'], ['Win', 1.25, 'MetaLeft'], ['Alt', 1.25, 'AltLeft'], ['', 6.25, 'Space'], ['Alt', 1.25, 'AltRight'], ['Fn', 1.25, 'Fn'], ['Menu', 1.25, 'ContextMenu'], ['Ctrl', 1.25, 'ControlRight'], 0.25,
      ['←', 1, 'ArrowLeft'], ['↓', 1, 'ArrowDown'], ['→', 1, 'ArrowRight']],
  ];
  const KEYS = [];
  ROWS.forEach((row, r) => {
    let x = 0;
    const y = r === 0 ? 0 : r + 0.25;
    for (const item of row) {
      if (typeof item === 'number') { x += item; continue; }
      KEYS.push({ label: item[0], w: item[1], code: item[2], x, y, cx: x + item[1] / 2, cy: y + 0.5, heat: 0 });
      x += item[1];
    }
  });
  const TOTAL_W = 18.25, TOTAL_H = 6.25;
  const byCode = new Map(KEYS.map((k, i) => [k.code, i]));

  let canvas, ctx, overlay, unit = 40, ox = 0, oy = 0, dpr = 1;
  let look = { mode: 'solid', brightness: 200, speed: 128, hue: 170, sat: 255, reactive: false };
  let override = null; // { rgb:[r,g,b] } or { perKey: [[r,g,b],...] }
  let ripples = [];
  let stars = new Float32Array(KEYS.length);
  let last = 0, running = false, looping = false, dirty = true, lastAutoPress = 0;

  function modeFor(name, reactive) {
    const n = String(name || '').toLowerCase();
    if (/^off$|none|disabled/.test(n)) return 'off';
    if (/ripple|splash|nexus|wide|cross/.test(n)) return 'ripple';
    if (reactive || /reactive|react|key ?press|typing/.test(n)) return 'reactive';
    if (/breath|pulse/.test(n)) return 'breath';
    if (/star|twinkle|\brain\b|raindrop|pixel|random|sparkle|digital/.test(n)) return 'stars';
    if (/spectrum|cycle|hue|colorful|colourful|neon/.test(n)) return 'cycle';
    if (/rainbow|wave|swirl|spiral|pinwheel|band|flow|stream|beacon|chevron/.test(n)) return 'wave';
    if (/gradient/.test(n)) return 'gradient';
    return 'solid';
  }

  function resize() {
    if (!canvas) return;
    dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    unit = Math.min((w - 40) / TOTAL_W, (h - 30) / TOTAL_H);
    ox = (w - unit * TOTAL_W) / 2;
    oy = (h - unit * TOTAL_H) / 2;
    buildOverlay(w, h);
    dirty = true;
    wake(); // canvas just became visible / resized
  }

  function rr(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y); c.lineTo(x + w - r, y); c.quadraticCurveTo(x + w, y, x + w, y + r);
    c.lineTo(x + w, y + h - r); c.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    c.lineTo(x + r, y + h); c.quadraticCurveTo(x, y + h, x, y + h - r);
    c.lineTo(x, y + r); c.quadraticCurveTo(x, y, x + r, y); c.closePath();
  }

  // Static layer: keycap borders, tops and legends. Drawn once per resize.
  function buildOverlay(w, h) {
    overlay = document.createElement('canvas');
    overlay.width = canvas.width; overlay.height = canvas.height;
    const c = overlay.getContext('2d');
    c.scale(dpr, dpr);
    const pad = unit * 0.06;
    c.font = `600 ${Math.max(9, unit * 0.24)}px Bahnschrift, 'Segoe UI', sans-serif`;
    c.textBaseline = 'middle';
    for (const k of KEYS) {
      const x = ox + k.x * unit + pad, y = oy + k.y * unit + pad, kw = k.w * unit - pad * 2, kh = unit - pad * 2;
      c.strokeStyle = 'rgba(255,255,255,0.10)'; c.lineWidth = 1;
      rr(c, x + 0.5, y + 0.5, kw - 1, kh - 1, unit * 0.1); c.stroke();
      c.fillStyle = 'rgba(10,10,15,0.55)';
      rr(c, x + unit * 0.09, y + unit * 0.06, kw - unit * 0.18, kh - unit * 0.2, unit * 0.08); c.fill();
      c.fillStyle = 'rgba(255,255,255,0.75)';
      c.fillText(k.label, x + unit * 0.17, y + kh * 0.38);
    }
  }

  function colorAt(i, t) {
    const k = KEYS[i];
    const v = look.brightness / 255;
    const s = look.sat / 255;
    const h = look.hue / 255;
    const sp = 0.15 + (look.speed / 255) * 1.6;
    switch (look.mode) {
      case 'off': return [0, 0, 0];
      case 'breath': return Color.hsvToRgb(h, s, v * (0.12 + 0.88 * (0.5 + 0.5 * Math.sin(t * sp * 2.2))));
      case 'cycle': return Color.hsvToRgb(h + t * sp * 0.12, 1, v);
      case 'wave': return Color.hsvToRgb(k.cx / TOTAL_W - t * sp * 0.25, 1, v);
      case 'gradient': return Color.hsvToRgb(h + k.cx / TOTAL_W * 0.5, s, v);
      case 'stars': {
        const tw = stars[i];
        return Color.hsvToRgb(h, s, v * (0.08 + 0.92 * tw));
      }
      case 'reactive': {
        const heat = k.heat;
        return Color.hsvToRgb(h + 0.15 * (1 - heat), s, v * (0.06 + 0.94 * heat));
      }
      case 'ripple': {
        let e = 0;
        for (const r of ripples) {
          const d = Math.hypot(k.cx - r.x, (k.cy - r.y) * 1.1);
          const rad = (t - r.t) * (3 + sp * 6);
          const band = Math.max(0, 1 - Math.abs(d - rad) / 1.2);
          e = Math.max(e, band * Math.max(0, 1 - (t - r.t) / 2.2));
        }
        return Color.hsvToRgb(h, s, v * (0.05 + 0.95 * e));
      }
      default: return Color.hsvToRgb(h, s, v);
    }
  }

  function step(t, dt) {
    const sp = 0.15 + (look.speed / 255) * 1.6;
    if (look.mode === 'stars') {
      for (let i = 0; i < stars.length; i++) {
        stars[i] = Math.max(0, stars[i] - dt * 1.2 * sp);
        if (Math.random() < dt * 0.6 * sp) stars[i] = 1;
      }
    }
    for (const k of KEYS) k.heat = Math.max(0, k.heat - dt * (0.6 + sp));
    ripples = ripples.filter((r) => t - r.t < 2.4);
    // demo presses so reactive modes show something even when nobody is typing
    if ((look.mode === 'reactive' || look.mode === 'ripple') && t - lastAutoPress > 0.7) {
      lastAutoPress = t;
      pressIndex(Math.floor(Math.random() * KEYS.length), t);
    }
  }

  function pressIndex(i, t) {
    const k = KEYS[i];
    if (!k) return;
    k.heat = 1;
    dirty = true;
    ripples.push({ x: k.cx, y: k.cy, t });
    if (ripples.length > 8) ripples.shift();
  }

  // The rAF loop only runs while the canvas is actually visible (window shown AND Lighting page open);
  // wake() restarts it. Static looks are drawn once, not 30x per second.
  function wake() {
    if (!running || looping || !canvas || document.hidden || !canvas.offsetParent) return;
    looping = true;
    last = 0;
    requestAnimationFrame(frame);
  }

  function frame(now) {
    if (!running || document.hidden || !canvas.offsetParent) { looping = false; return; }
    requestAnimationFrame(frame);
    if (now - last < 33) return; // cap ~30 fps
    const t = now / 1000;
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 0.033;
    last = now;
    const animated = look.mode !== 'solid' && look.mode !== 'off' && look.mode !== 'gradient';
    if (!animated && !dirty) return;
    dirty = false;
    step(t, dt);
    draw(t);
  }

  function draw(t) {
    const w = canvas.width / dpr, h = canvas.height / dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    // case
    ctx.fillStyle = '#0d0d14';
    rr(ctx, ox - unit * 0.3, oy - unit * 0.3, unit * TOTAL_W + unit * 0.6, unit * TOTAL_H + unit * 0.6, unit * 0.25); ctx.fill();
    ctx.strokeStyle = 'rgba(0,240,255,0.25)'; ctx.lineWidth = 1; ctx.stroke();
    const pad = unit * 0.06;
    for (let i = 0; i < KEYS.length; i++) {
      const k = KEYS[i];
      let c;
      if (override && override.perKey) c = override.perKey[i] || [0, 0, 0];
      else if (override && override.rgb) c = override.rgb;
      else c = colorAt(i, t);
      const x = ox + k.x * unit + pad, y = oy + k.y * unit + pad, kw = k.w * unit - pad * 2, kh = unit - pad * 2;
      // underglow
      ctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},0.22)`;
      rr(ctx, x - 2, y - 2, kw + 4, kh + 4, unit * 0.14); ctx.fill();
      // keycap lit by LED
      ctx.fillStyle = `rgb(${18 + c[0] * 0.7 | 0},${18 + c[1] * 0.7 | 0},${24 + c[2] * 0.7 | 0})`;
      rr(ctx, x, y, kw, kh, unit * 0.1); ctx.fill();
    }
    if (overlay) ctx.drawImage(overlay, 0, 0, w, h);
  }

  window.Preview = {
    KEYS,
    init(cv) {
      canvas = cv;
      ctx = canvas.getContext('2d');
      new ResizeObserver(resize).observe(canvas);
      resize();
      running = true;
      wake();
      document.addEventListener('visibilitychange', () => { last = 0; dirty = true; wake(); });
      window.addEventListener('keydown', (e) => {
        const i = byCode.get(e.code);
        if (i !== undefined) pressIndex(i, performance.now() / 1000);
      });
    },
    setLook({ effectName, reactive, brightness, speed, hue, sat }) {
      look = {
        mode: modeFor(effectName, reactive),
        brightness: brightness == null ? 200 : brightness,
        speed: speed == null ? 128 : speed,
        hue: hue || 0,
        sat: sat == null ? 255 : sat,
      };
      dirty = true;
      return look.mode;
    },
    setOverride(o) { override = o; dirty = true; },
    wake,
    modeFor,
  };
})();
