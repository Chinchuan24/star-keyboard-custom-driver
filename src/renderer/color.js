'use strict';
// Colour helpers. Device hue/sat/brightness are 0-255 ints.
(function () {
  function hsvToRgb(h, s, v) {
    // h 0-1, s 0-1, v 0-1 -> [r,g,b] 0-255
    h = ((h % 1) + 1) % 1;
    const i = Math.floor(h * 6), f = h * 6 - i;
    const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
    const m = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
    return [Math.round(m[0] * 255), Math.round(m[1] * 255), Math.round(m[2] * 255)];
  }
  function rgbToHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    let h = 0;
    if (d) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
      if (h < 0) h += 1;
    }
    return [h, max ? d / max : 0, max];
  }
  function toHex(r, g, b) {
    return [r, g, b].map((x) => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, '0')).join('');
  }
  function fromHex(hex) {
    const m = String(hex).trim().replace(/^#/, '');
    const full = m.length === 3 ? m.split('').map((c) => c + c).join('') : m;
    if (!/^[0-9a-f]{6}$/i.test(full)) return null;
    return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
  }
  // device units
  function devToRgb(hue, sat, bri = 255) {
    return hsvToRgb((hue || 0) / 255, (sat == null ? 255 : sat) / 255, bri / 255);
  }
  function rgbToDev(r, g, b) {
    const [h, s, v] = rgbToHsv(r, g, b);
    return { hue: Math.round(h * 255) % 256, sat: Math.round(s * 255), val: Math.round(v * 255) };
  }
  window.Color = { hsvToRgb, rgbToHsv, toHex, fromHex, devToRgb, rgbToDev };
})();
