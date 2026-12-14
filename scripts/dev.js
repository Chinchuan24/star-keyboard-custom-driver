'use strict';
// `npm run dev`: launches Electron with KEYGLOW_MOCK=1 (no cross-env needed).
const { spawn } = require('child_process');
const path = require('path');
const electron = require('electron'); // resolves to the binary path when required from Node

const child = spawn(electron, [path.join(__dirname, '..'), ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, KEYGLOW_MOCK: '1' },
  windowsHide: false,
});
child.on('exit', (code) => process.exit(code == null ? 0 : code));
