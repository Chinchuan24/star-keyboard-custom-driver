'use strict';
// Generates build/icon.png (256) and assets/tray.png (32) procedurally. No dependencies.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, px) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function hsv(h, s, v) {
  const i = Math.floor(h * 6), f = h * 6 - i, p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
  return [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][((i % 6) + 6) % 6];
}
function sdRoundBox(x, y, hw, hh, r) {
  const qx = Math.abs(x) - hw + r, qy = Math.abs(y) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
function render(size) {
  const px = Buffer.alloc(size * size * 4);
  const SS = 4;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let R = 0, G = 0, B = 0, A = 0;
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const u = ((x + (sx + 0.5) / SS) / size) * 2 - 1;
      const v = ((y + (sy + 0.5) / SS) / size) * 2 - 1;
      const outer = sdRoundBox(u, v, 0.94, 0.94, 0.3);
      if (outer > 0) continue;
      let c = [0.06, 0.07, 0.1];
      const ring = sdRoundBox(u, v + 0.04, 0.6, 0.6, 0.2);
      const ang = Math.atan2(v, u) / (2 * Math.PI) + 0.5;
      const glow = Math.exp(-Math.abs(ring) * (size < 64 ? 9 : 14));
      const rc = hsv(ang, 0.85, 1);
      c = c.map((ch, i) => ch + rc[i] * glow * 0.9);
      const cap = sdRoundBox(u, v + 0.04, 0.48, 0.48, 0.14);
      if (cap < 0) {
        const t = (v + 0.5);
        c = [0.13 + 0.05 * (1 - t), 0.14 + 0.05 * (1 - t), 0.19 + 0.06 * (1 - t)];
        const top = sdRoundBox(u, v - 0.02, 0.36, 0.34, 0.1);
        if (top < 0) c = [0.17, 0.18, 0.25];
      }
      R += Math.min(1, c[0]); G += Math.min(1, c[1]); B += Math.min(1, c[2]); A += 1;
    }
    const n = SS * SS, o = (y * size + x) * 4;
    if (A) { px[o] = (R / A) * 255; px[o + 1] = (G / A) * 255; px[o + 2] = (B / A) * 255; }
    px[o + 3] = (A / n) * 255;
  }
  return png(size, px);
}

const root = path.join(__dirname, '..');
fs.mkdirSync(path.join(root, 'build'), { recursive: true });
fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
fs.writeFileSync(path.join(root, 'build', 'icon.png'), render(256));
fs.writeFileSync(path.join(root, 'assets', 'icon.png'), render(256));
fs.writeFileSync(path.join(root, 'assets', 'tray.png'), render(32));
console.log('icons written');
