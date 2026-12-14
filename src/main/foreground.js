'use strict';
// Foreground-process watcher: one long-lived PowerShell child that queries user32 once a second
// and prints the foreground process name only when it changes.
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const PS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class KGFg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
}
"@
$last = $null
while ($true) {
  $h = [KGFg]::GetForegroundWindow()
  $p = [uint32]0
  [void][KGFg]::GetWindowThreadProcessId($h, [ref]$p)
  $n = ''
  if ($p -ne 0) { try { $n = (Get-Process -Id $p -ErrorAction Stop).ProcessName } catch { $n = '' } }
  if ($n -ne $last) { [Console]::Out.WriteLine("FG:" + $n); [Console]::Out.Flush(); $last = $n }
  Start-Sleep -Milliseconds 1000
}
`;

class ForegroundWatcher extends EventEmitter {
  constructor() {
    super();
    this.child = null;
    this.current = '';
    this.recent = [];
    this.wanted = false;
    this.restartTimer = null;
  }

  start() {
    if (process.platform !== 'win32') return;
    this.wanted = true;
    if (this.child) return;
    const encoded = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
    try {
      this.child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (e) {
      console.error('[KeyGlow] foreground watcher spawn failed:', e.message);
      this.child = null;
      return;
    }
    let buf = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line.startsWith('FG:')) this._onName(line.slice(3).trim());
      }
    });
    this.child.on('error', () => {});
    this.child.on('exit', () => {
      this.child = null;
      if (this.wanted) {
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => this.start(), 5000);
      }
    });
  }

  _onName(name) {
    this.current = name;
    if (name) {
      this.recent = [name, ...this.recent.filter((n) => n.toLowerCase() !== name.toLowerCase())].slice(0, 15);
    }
    this.emit('change', name);
  }

  stop() {
    this.wanted = false;
    clearTimeout(this.restartTimer);
    if (this.child) {
      try { this.child.kill(); } catch (_) { /* ignore */ }
      this.child = null;
    }
  }
}

module.exports = { ForegroundWatcher };
