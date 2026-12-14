<p align="center"><img src="branding/banner.png" alt="Star Keyboard Custom Driver" width="100%"></p>

# Star Keyboard Custom Driver

A free, open-source Windows app for controlling the RGB lighting on **Star keyboards** (built and tested on the **Stars80**), with a cyberpunk-style interface.

It was made because we could not find working official software for these boards. Plug the keyboard in, open the app, and change the lights.

**[Download the latest version for Windows](https://github.com/Chinchuan24/star-keyboard-custom-driver/releases/latest)** - one `.exe`, no install needed.

> **Unofficial project.** Not made by, affiliated with, or endorsed by the keyboard's manufacturer.

![Lighting page](docs/lighting.png)

## What it does

**Lighting**
- Every lighting effect built into the keyboard, with brightness, speed and colour controls
- Colour picker with hex input and swatches
- Live on-screen preview of the keyboard
- Auto-save to the keyboard's own memory, so the look stays after closing the app, plus **Undo** to go back

**One-click looks**
- A preset gallery (Night City, Neon Rain, Matrix, Ice, Ember and more)

**Effects Studio** (the app drives the lights)
- Audio visualizer: lights react to whatever your PC is playing
- Screen colour sync: lights follow the colours on your screen
- CPU load meter: green when idle, red when busy
- Focus timer: lights shift as a work session runs and flash when it ends

**Profiles and automation**
- Save, rename, export and import profiles
- Switch profile automatically when a chosen app or game is in front
- Day/night schedule
- Lights off when the PC is locked or idle, back on when you return

**Everyday use**
- Tray icon with quick profile switching, start with Windows
- Global hotkeys for brightness, next effect and lights on/off
- `Ctrl+K` command palette
- Sync the same look across every connected keyboard
- First-run guided tour, tooltips on every control, "Reduce effects" option

## Compared to official software

We could not find or test official software for these keyboards, so this table only states what **this app** does. Check the vendor's own tool, if you have one, for what it offers.

| | Star Keyboard Custom Driver |
|---|---|
| Price | Free |
| Source code | Open (MIT), read it and change it |
| Account or sign-in | None |
| Internet connection | Not needed; the app makes no network requests |
| Telemetry | None |
| Audio and screen-reactive lighting | Yes |
| Per-app automatic profiles | Yes |
| Profile export/import | Yes, plain JSON files |
| Touches key mapping or firmware | Never; lighting commands only |
| Other VIA-compatible keyboards | Should work (untested) |

## Supported keyboards

| Keyboard | Status |
|---|---|
| **Stars80** (USB `342D:E401`, VIA protocol v12) | Working: effect, brightness, speed, colour and save, tested on real hardware |
| Other keyboards with VIA firmware | Expected to work through the same driver; not tested |
| Stars80 over its **2.4G wireless dongle** (`0C45:FEFE`, reports itself as "STELLA87") | Detected only. Lighting control over wireless is not confirmed yet (only tested while the keyboard was on the cable); use the USB cable to change lighting. Help wanted |

Known limits on the Stars80:
- The keyboard does not report effect names, so the names shown are best guesses from the standard QMK order and some may be labelled wrongly.
- This firmware has no built-in key-press reactive effects.
- Per-key colours are not available over VIA; app-driven effects change the whole keyboard at once.

## Install and run

### Download (easiest)

1. Get `StarKeyboardDriver-1.0.0-portable.exe` from the [latest release](https://github.com/Chinchuan24/star-keyboard-custom-driver/releases/latest).
2. Double-click it. Nothing is installed.

The `.exe` is not code-signed, so Windows SmartScreen may show a warning the first time: click **More info**, then **Run anyway**. It unpacks itself on each launch, so the window takes a few seconds to appear.

### Run from source

You need [Node.js](https://nodejs.org) 20 or newer.

```powershell
git clone https://github.com/Chinchuan24/star-keyboard-custom-driver.git
cd star-keyboard-custom-driver
npm install
npm start
```

Other commands:

- `npm run dev` runs the app with a fake keyboard, so you can try it without hardware
- `npm run check` runs the syntax and driver self-test
- `npm run dist` builds the portable `.exe` into `dist/`

Close the vendor's software and VIA/web configurators first: only one program can talk to the keyboard's lighting channel at a time.

## Safety

- The drivers only send lighting commands. Bootloader, EEPROM-reset, key-mapping and firmware commands are never sent.
- Your lighting changes are saved to the keyboard's own memory automatically (about 1.5 s after the last change), so they stay after you close the app or unplug the keyboard. Temporary effects such as audio sync are never saved. You can turn auto-save off in Settings.
- This is community software, provided as is, with no warranty.

## Adding a keyboard

Each keyboard is one file in `src/main/drivers/`. The interface is described in [`src/main/drivers/CONTRACT.md`](src/main/drivers/CONTRACT.md). Pull requests are welcome, especially for lighting control over the 2.4G dongle.

## License

MIT
