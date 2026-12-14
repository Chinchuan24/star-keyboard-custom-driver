'use strict';
// `npm run check`: syntax-checks every JS file and smoke-tests the device manager with ONLY the mock driver
// (real drivers are loaded to verify they parse, but never matched/opened, so real keyboards are untouched).
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const files = [];
(function walk(d) {
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (f.endsWith('.js')) files.push(p);
  }
})(path.join(root, 'src'));
files.push(...fs.readdirSync(__dirname).map((f) => path.join(__dirname, f)));

let bad = 0;
for (const f of files) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  } catch (e) {
    bad++;
    console.error(`SYNTAX FAIL ${path.relative(root, f)}\n${e.stderr}`);
  }
}
console.log(`syntax: ${files.length - bad}/${files.length} ok`);

process.env.KEYGLOW_MOCK = '1';
const { DeviceManager } = require('../src/main/deviceManager');
(async () => {
  const dm = new DeviceManager();
  dm.loadDrivers();
  console.log('driver load:', JSON.stringify(dm.driverLoad));
  dm.drivers = dm.drivers.filter((d) => d.id === 'mock');
  dm._enumerate = () => require('../src/main/drivers/mock.js').fakeDevices();
  dm.on('toast', (t) => console.log('toast', t));
  await dm.poll();
  const [d] = dm.list();
  if (!d) throw new Error('mock device did not connect');
  console.log('connected:', d.name, d.protocol, JSON.stringify(d.state));
  const ps = [];
  for (let i = 0; i < 50; i++) ps.push(dm.setState(d.id, { hue: i }));
  const results = await Promise.all(ps);
  const inst = dm.get(d.id).inst;
  console.log(`50 setState calls -> ${inst.writes} driver writes (coalesced), final hue ${inst.state.hue}`, results.every((r) => r.ok));
  await dm.call(d.id, 'save');
  dm._enumerate = () => [];
  await dm.poll();
  console.log('after unplug:', dm.list().length, 'devices');
  await dm.stop();
  if (bad) process.exit(1);
})().catch((e) => { console.error('SMOKE FAIL', e); process.exit(1); });
