'use strict';
// Fake keyboard for development. Loaded by the device manager only when KEYGLOW_MOCK=1.
// It does not touch any real HID device: match() only accepts the synthetic entry the
// device manager injects (path starting with "mock://").

const EFFECTS = [
  { id: 0, name: 'Off' },
  { id: 1, name: 'Solid Color' },
  { id: 2, name: 'Breathing' },
  { id: 3, name: 'Rainbow Wave' },
  { id: 4, name: 'Spectrum Cycle' },
  { id: 5, name: 'Reactive' },
  { id: 6, name: 'Ripple' },
  { id: 7, name: 'Starlight' },
];

class MockDriver {
  static id = 'mock';

  static match(hidDevice) {
    return typeof hidDevice.path === 'string' && hidDevice.path.startsWith('mock://');
  }

  // Synthetic device entries injected by the device manager when mock mode is on.
  static fakeDevices() {
    return [
      { path: 'mock://keyglow-80', vendorId: 0x1234, productId: 0x0080, product: 'KeyGlow Mock 80', manufacturer: 'KeyGlow', usagePage: 0xff60, usage: 0x61, interface: 1 },
    ];
  }

  constructor(hidDevice) {
    this.dev = hidDevice;
    this.state = { effect: 3, brightness: 200, speed: 128, hue: 170, sat: 255 };
    this.opened = false;
    this.writes = 0;
  }

  async open() {
    await new Promise((r) => setTimeout(r, 80));
    this.opened = true;
  }

  async close() {
    this.opened = false;
  }

  getInfo() {
    return {
      name: this.dev.product || 'KeyGlow Mock 80',
      vendorId: this.dev.vendorId,
      productId: this.dev.productId,
      protocol: 'Mock v1',
      firmware: '0.0.1-dev',
      capabilities: {
        effects: EFFECTS,
        brightness: { min: 0, max: 255 },
        speed: { min: 0, max: 255 },
        color: true,
        perKey: false,
        save: true,
        reactiveEffects: [5, 6],
      },
    };
  }

  _check() {
    if (!this.opened) throw new Error('Mock keyboard is not open');
  }

  async getState() {
    this._check();
    return { ...this.state };
  }

  async setState(partial) {
    this._check();
    for (const k of ['effect', 'brightness', 'speed', 'hue', 'sat']) {
      if (partial[k] !== undefined) this.state[k] = Math.max(0, Math.min(255, Math.round(partial[k])));
    }
    this.writes++;
  }

  async save() {
    this._check();
    this.saved = { ...this.state };
  }
}

module.exports = MockDriver;
