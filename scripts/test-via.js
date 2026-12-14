'use strict';
// Live test for the VIA driver. Cycles effects/colours/brightness, then restores the original
// state exactly. Never calls save(), so nothing is written to keyboard EEPROM.
//   node scripts/test-via.js
const path = require('path');
const HID = require('node-hid');
const ViaDriver = require(path.join(__dirname, '..', 'src', 'main', 'drivers', 'via.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FIELDS = ['effect', 'brightness', 'speed', 'hue', 'sat'];

async function main() {
  const hidDev = HID.devices().find((d) => ViaDriver.match(d));
  if (!hidDev) throw new Error('No VIA raw-HID keyboard found');
  console.log('Matched:', hidDev.product, hex4(hidDev.vendorId), hex4(hidDev.productId), hidDev.path);

  const drv = new ViaDriver(hidDev);
  let original = null;
  let restored = false;
  const restore = async () => {
    if (restored || !original) return;
    restored = true;
    await drv.setState(original);
    let now = await drv.getState();
    // This firmware quantises brightness (~100 levels, readback <= written, not idempotent),
    // so find the written value whose readback equals the original, or the closest reachable.
    if (now.brightness !== original.brightness) {
      let bestWrite = original.brightness;
      let bestGot = now.brightness;
      for (let b = Math.max(0, original.brightness - 4); b <= 255; b++) {
        await drv.setState({ brightness: b });
        const got = (await drv.getState()).brightness;
        if (Math.abs(got - original.brightness) < Math.abs(bestGot - original.brightness)) { bestGot = got; bestWrite = b; }
        if (got === original.brightness) break;
      }
      await drv.setState({ brightness: bestWrite });
      now = await drv.getState();
    }
    const diffs = FIELDS.filter((k) => now[k] !== original[k]);
    const onlyBrightnessQuantised = diffs.length === 1 && diffs[0] === 'brightness' && Math.abs(now.brightness - original.brightness) <= 4;
    console.log('\nRestored:', JSON.stringify(now),
      diffs.length === 0 ? '-> matches original'
        : onlyBrightnessQuantised ? `-> brightness ${now.brightness} vs ${original.brightness} (firmware quantisation; RAM only, power-cycle restores EEPROM value)`
          : '-> MISMATCH vs ' + JSON.stringify(original));
    if (diffs.length && !onlyBrightnessQuantised) process.exitCode = 1;
  };
  process.on('SIGINT', () => { restore().finally(() => process.exit(130)); });

  let t0 = Date.now();
  await drv.open();
  console.log(`open() took ${Date.now() - t0} ms (includes effect probe)`);

  const info = drv.getInfo();
  const caps = info.capabilities;
  console.log('Info:', { ...info, capabilities: { ...caps, effects: `${caps.effects.length} effects` } });
  console.log('Effect ids:', caps.effects.map((e) => `${e.id}=${e.name}`).join(', '));
  console.log('Reactive ids:', caps.reactiveEffects.join(','));

  original = await drv.getState();
  console.log('Original state:', JSON.stringify(original));

  try {
    const ids = caps.effects.map((e) => e.id).filter((id) => id !== 0);
    const pick = [ids[0], ids[Math.floor(ids.length / 4)], ids[Math.floor(ids.length / 2)], ids[Math.floor(ids.length * 0.75)]]
      .filter((v, i, a) => v !== undefined && a.indexOf(v) === i);

    const step = async (label, partial, wait = 1000) => {
      const t = Date.now();
      await drv.setState(partial);
      console.log(`  ${label.padEnd(28)} ${JSON.stringify(partial)}  (${Date.now() - t} ms)`);
      await sleep(wait);
    };

    console.log('\nEffects:');
    for (const id of pick) await step(`effect ${id} ${caps.effects.find((e) => e.id === id).name}`, { effect: id });

    console.log('\nColours (solid):');
    await step('solid, full brightness', { effect: ids[0], brightness: 255, sat: 255 });
    for (const hue of [0, 85, 170, 213]) await step(`hue ${hue}`, { hue });

    console.log('\nBrightness:');
    for (const b of [255, 120, 40, 255]) await step(`brightness ${b}`, { brightness: b });

    console.log('\nCoalescing: 90 setState calls at ~30 Hz (hue sweep)');
    let writes = 0;
    const orig = drv._setValue.bind(drv);
    drv._setValue = (...a) => { writes++; return orig(...a); };
    const calls = [];
    t0 = Date.now();
    for (let i = 0; i < 90; i++) {
      calls.push(drv.setState({ hue: (i * 4) & 255 }));
      await sleep(33);
    }
    // burst: 200 calls with no gap should collapse into very few writes
    const burstStart = writes;
    for (let i = 0; i < 200; i++) calls.push(drv.setState({ hue: i }));
    await Promise.all(calls);
    drv._setValue = orig;
    console.log(`  sweep: 90 calls over ${Date.now() - t0} ms -> ${burstStart} device writes; burst: 200 calls -> ${writes - burstStart} writes`);
    const after = await drv.getState();
    console.log('  final hue after burst (expect 199):', after.hue);
    await sleep(500);
  } finally {
    await restore();
    await drv.close();
  }
}

function hex4(n) { return '0x' + n.toString(16).padStart(4, '0'); }

main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
