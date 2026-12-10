import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';

// CDP/DOM clicks bypass non-client hit testing. Ask the real window procedure
// what Windows would do at the center of each DIP-space renderer target.
export function assertCaptionHitTests(win, screen, points) {
  const bounds = win.getContentBounds();
  const handle = win.getNativeWindowHandle();
  const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE();
  const packed = points.map(({ x, y }) => {
    const p = screen.dipToScreenPoint({ x: Math.round(bounds.x + x), y: Math.round(bounds.y + y) });
    return ((p.y & 0xffff) << 16) | (p.x & 0xffff);
  });
  const script = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Hit {
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, int m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
}
'@
[void][Hit]::SetThreadDpiAwarenessContext([IntPtr](-4))
foreach ($p in @(${packed.join(',')})) { [Hit]::SendMessage([IntPtr]([long]${hwnd}), 132, [IntPtr]::Zero, [IntPtr]$p).ToInt64() }
`;
  // Do not block the Electron main thread while SendMessage calls its window proc.
  return new Promise((resolve, reject) => {
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 10000 }, (error, stdout) => {
        if (error) return reject(error);
        try {
          assert.deepEqual(stdout.trim().split(/\s+/).map(Number), points.map(p => p.hit), 'Unexpected WM_NCHITTEST result');
          resolve();
        } catch (e) { reject(e); }
      });
  });
}
