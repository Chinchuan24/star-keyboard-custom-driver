'use strict';
// Foreground-process watcher: one long-lived PowerShell child that queries user32 every 1.5 s (cheap: the process name is only resolved when the pid changes)
// and prints the foreground process name only when it changes.
const { spawn } = require('child_process');
const os = require('os');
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
$lastPid = [uint32]0
$n = ''
while ($true) {
  $h = [KGFg]::GetForegroundWindow()
  $p = [uint32]0
  [void][KGFg]::GetWindowThreadProcessId($h, [ref]$p)
  if ($p -ne $lastPid) {
    # only look the process name up when the foreground process actually changed
    $lastPid = $p
    $n = ''
    if ($p -ne 0) { try { $n = (Get-Process -Id $p -ErrorAction Stop).ProcessName } catch { $n = '' } }
    if ($n -ne $last) { [Console]::Out.WriteLine("FG:" + $n); [Console]::Out.Flush(); $last = $n }
  }
  Start-Sleep -Milliseconds 1500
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
    this.failures = 0;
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
    const child = this.child;
    const startedAt = Date.now();
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (_) { /* optional */ }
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
    child.on('error', () => {});
    child.on('exit', () => {
      if (this.child === child) this.child = null; // a stale child must not clear a newer one
      else return;
      if (this.wanted) {
        // back off if it keeps dying quickly (e.g. PowerShell blocked by policy)
        this.failures = Date.now() - startedAt < 10000 ? this.failures + 1 : 0;
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => this.start(), Math.min(60000, 5000 * 2 ** Math.min(this.failures, 4)));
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
