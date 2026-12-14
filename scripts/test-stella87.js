'use strict';
// Live test for the STELLA87 driver (SONiX 2.4G receiver 0C45:FEFE, AA/55 vendor protocol).
// Reads the current LED block, shows static red, then breathing blue, then writes the original
// 16-byte block back and verifies it. Never calls save().
//   node scripts/test-stella87.js [waitSeconds] [--blind [--restore=<32 hex chars>]]
// If the keyboard is asleep the receiver does not answer: press a key on the STELLA87 while
// the script is waiting.
const path = require('path');
const HID = require('node-hid');
const Driver = require(path.join(__dirname, '..', 'src', 'main', 'drivers', 'stella87.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (b) => Buffer.from(b).toString('hex').replace(/(..)/g, '$1 ').trim();

async function main() {
  const blind = process.argv.includes('--blind');
  const waitS = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) || 30);
  const hidDev = HID.devices().find((d) => Driver.match(d));
  if (!hidDev) throw new Error('No STELLA87 receiver/keyboard interface found');
  console.log('Matched:', hidDev.product, hidDev.vendorId.toString(16), hidDev.productId.toString(16), 'MI', hidDev.interface);

  const drv = new Driver(hidDev, { blind });
  await drv.open();
  try {
    const t0 = Date.now();
    while (!drv.live && Date.now() - t0 < waitS * 1000) {
      process.stdout.write(`\rNo reply from keyboard yet - press a key on the STELLA87 (${Math.round((waitS * 1000 - (Date.now() - t0)) / 1000)}s)  `);
      await drv.reprobe({ attempts: 1 });
    }
    console.log();
    const info = drv.getInfo();
    console.log('Protocol:', info.protocol, '| effects:', info.capabilities.effects.length);
    if (!drv.live && blind) {
      // Write-only experiment for a human watching the keyboard. Cannot read the original
      // lighting, so it finishes on the block given with --restore=<32 hex chars>, else the
      // family's factory default (static, multicolour, brightness 5, speed 3).
      const restoreHex = (process.argv.find((a) => a.startsWith('--restore=')) || '').slice(10);
      const finalBlock = restoreHex
        ? Buffer.from(restoreHex, 'hex')
        : Buffer.from([1, 255, 255, 255, 255, 0, 0, 0, 1, 5, 3, 0, 0, 0, 0xaa, 0x55]);
      console.log('BLIND MODE: watch the STELLA87. 3 s static RED, 3 s breathing BLUE, then', hex(finalBlock));
      await drv.setState({ effect: 1, hue: 0, sat: 255, brightness: 255 });
      await sleep(3000);
      await drv.setState({ effect: 7, hue: 170, sat: 255, brightness: 143, speed: 255 });
      await sleep(3000);
      await drv.writeRawLedBlock(finalBlock);
      console.log('BLIND MODE done. Did the keyboard change colour? (no replies are expected)');
      return;
    }
    if (!drv.live) {
      console.log('RESULT: detected, not controllable (keyboard never answered). Nothing was changed.');
      console.log('        Optional human-observed test: node scripts/test-stella87.js 5 --blind [--restore=<16-byte hex>]');
      process.exitCode = 2;
      return;
    }
    console.log('Device info:', hex(drv.devInfo));
    const original = await drv.readRawLedBlock();
    console.log('Original LED block:', hex(original), '->', JSON.stringify(await drv.getState()));

    let restored = false;
    const restore = async () => {
      if (restored) return;
      restored = true;
      await drv.writeRawLedBlock(original);
      const now = await drv.readRawLedBlock();
      console.log('Restored LED block:', hex(now), now.equals(original) ? '(exact match)' : '(MISMATCH)');
    };
    process.on('SIGINT', () => restore().finally(() => process.exit(130)));

    try {
      console.log('-> Static red, full brightness');
      await drv.setState({ effect: 1, hue: 0, sat: 255, brightness: 255 });
      console.log('   readback', JSON.stringify(await drv.getState()));
      await sleep(2500);
      console.log('-> Breathing blue, mid brightness, fast');
      await drv.setState({ effect: 7, hue: 170, sat: 255, brightness: 143, speed: 255 });
      console.log('   readback', JSON.stringify(await drv.getState()));
      await sleep(3000);
    } finally {
      await restore();
    }
  } finally {
    await drv.close();
  }
}

main().catch((e) => { console.error('FAILED:', e.message); process.exitCode = 1; });
