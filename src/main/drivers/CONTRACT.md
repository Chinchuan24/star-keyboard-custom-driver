# Driver contract (shared by all workers — do not change without the lead)

Runtime: Electron 45 main process, CommonJS, `node-hid@3` (already installed, works).
Each driver lives in `src/main/drivers/<name>.js` and exports a class:

```js
class Driver {
  static id = 'via';                 // unique string
  static match(hidDevice) {}          // hidDevice = entry from require('node-hid').devices(); return true if this driver owns it
  constructor(hidDevice) {}
  async open() {}                     // open HID path; throw on failure
  async close() {}
  getInfo() {                         // sync, valid after open()
    return {
      name: 'Stars80', vendorId, productId, protocol: 'VIA v12', firmware: '...',
      capabilities: {
        effects: [{ id: 0, name: 'Off' }, ...],   // ids are what setState({effect}) accepts
        brightness: { min: 0, max: 255 },
        speed: { min: 0, max: 255 } | null,
        color: true,                              // hue/sat settable
        perKey: false,                            // true only if setPerKey works
        save: true,                               // save() persists to keyboard memory
        reactiveEffects: [ids],                   // effect ids that react to key presses
      },
    };
  }
  async getState()  { return { effect, brightness, speed, hue, sat }; }  // all 0-255 ints (effect = id)
  async setState(partial) {}          // any subset of the getState fields; RAM only, must be fast (called up to ~30x/s by software effects)
  async save() {}                     // persist current state to keyboard EEPROM/flash
  async setPerKey(colors) {}          // optional; colors = [{index, r, g, b}]
}
module.exports = Driver;
```

Rules:
- Never send bootloader-jump, EEPROM-reset, keymap-write or firmware commands.
- Serialize HID writes (one in flight at a time); drop/coalesce stale writes rather than queueing hundreds.
- Errors: throw `Error` with a readable message; never crash the process on device unplug.
