// Build first, then ELECTRON_BINARY=<path to electron.exe> node tests/electron/sidebar.mjs.
// Uses the built renderer and a real frameless HWND. Only daemon/host data are fixtures.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertCaptionHitTests } from './windowsHitTest.mjs';

const polish = process.argv.includes('--polish');

async function exercise() {
  const { app, BrowserWindow, screen, session } = await import('electron');
  let stage = 'window ready';
  const deadline = setTimeout(() => { console.error('Timed out at ' + stage); app.exit(1); }, polish ? 130000 : 40000);
  try {
    await app.whenReady();
    stage = 'renderer startup';
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_, done) => done({ cancel: true }));
    const win = new BrowserWindow({ frame: false, show: false, width: 1000, height: 740,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false,
        preload: fileURLToPath(new URL('./sidebar-preload.cjs', import.meta.url)) } });
    const wc = win.webContents;
    wc.on('render-process-gone', (_, info) => console.error('Renderer process gone:', info.reason));
    stage = 'bundle load';
    await win.loadFile(fileURLToPath(new URL('../../dist/index.html', import.meta.url)));
    win.show();
    win.focus();
    wc.focus();
    wc.debugger.attach();
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    stage = 'renderer hydration';
    const evaluate = (fn, arg = null) => wc.executeJavaScript('(' + fn + ')(' + JSON.stringify(arg) + ')');
    const wait = async selector => {
      for (let i = 0; i < 120; ++i) {
        if (await evaluate(s => !!document.querySelector(s), selector)) return;
        await sleep(70);
      }
      throw new Error('Missing ' + selector + ': ' + await evaluate(() => document.body.innerText.slice(0, 600)));
    };
    await wait('[data-scene="home"]');
    await wait('[data-assistant-workspace="qa"]:not(:disabled)');
    const click = async selector => {
      const point = await evaluate(s => {
        const r = document.querySelector(s).getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, selector);
      for (const type of ['mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent',
        { ...point, type, button: 'left', clickCount: 1 });
    };
    const shortcut = async () => {
      for (const type of ['rawKeyDown', 'keyUp']) await wc.debugger.sendCommand('Input.dispatchKeyEvent',
        { type, modifiers: 2, key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66 });
    };

    const toggle = '[aria-controls="flint-sidebar"]';
    let hitCount = 0;
    for (const reopen of ['pointer', 'shortcut']) {
      stage = 'collapse using ' + reopen;
      if (reopen === 'pointer') await shortcut(); else await click(toggle);
      await wait('#flint-rail-surface[hidden]');
      const collapsed = await evaluate(s => {
        const button = document.querySelector(s).getBoundingClientRect();
        const header = document.querySelector('header');
        const y = button.y + button.height / 2;
        const points = [{ x: button.x + button.width / 2, y, hit: 1 }];
        for (let x = button.right + 10; x < header.clientWidth; x += 4) {
          if (document.elementFromPoint(x, y) === header) { points.push({ x, y, hit: 2 }); break; }
        }
        return points;
      }, toggle);
      assert.equal(collapsed.length, 2, 'Need both a no-drag control and a blank draggable caption');
      stage = 'collapsed hit test';
      await assertCaptionHitTests(win, screen, collapsed);
      if (reopen === 'pointer') await click(toggle); else await shortcut();
      await wait('[data-assistant-workspace="qa"]');
      for (let i = 0; i < 60; ++i) {
        const settled = await evaluate(() => {
          const surface = document.querySelector('#flint-rail-surface[data-mode="fixed"]');
          if (!surface) return false;
          const r = surface.getBoundingClientRect();
          return Math.abs(r.left) < 0.5 && getComputedStyle(surface).opacity === '1';
        });
        if (settled) break;
        await sleep(30);
      }
      stage = 'expanded control bounds';
      const expanded = await evaluate(s => {
        const points = [];
        for (const el of document.querySelectorAll(s + ', #flint-sidebar button, #flint-sidebar input')) {
          const r = el.getBoundingClientRect();
          for (const [x,y] of [[r.left+2,r.top+2], [r.right-2,r.bottom-2], [r.x+r.width/2,r.y+r.height/2]]) {
            const hit = document.elementFromPoint(x, y);
            // Rounded sidebar controls need not paint their transparent corners, but
            // those points must STILL pass WM_NCHITTEST below. The square toggle
            // and the actionable center of every control must also receive DOM input.
            if ((el.matches(s) || x === r.x+r.width/2) && !el.contains(hit)) {
              throw new Error('Obscured ' + (el.ariaLabel || el.textContent) + ' at ' + [x,y] + ': ' + hit?.outerHTML.slice(0,180));
            }
            points.push({x, y, hit: 1});
          }
        }
        return points;
      }, toggle);
      assert.ok(expanded.length >= 36, 'Check toolbar, rail, roster and footer targets');
      stage = 'expanded hit test';
      await assertCaptionHitTests(win, screen, expanded);
      hitCount += collapsed.length + expanded.length;
      const scene = reopen === 'pointer' ? 'memory' : 'home';
      await click('[data-scene-nav="' + scene + '"]');
      await wait('[data-scene="' + scene + '"]');
    }
    console.log('PASS: Electron ' + process.versions.electron + ' Windows HWND: ' + hitCount +
      ' native hit tests; Ctrl+B and pointer in both directions, subsequent scene click delivered.');
    if (polish) {
      stage = 'renderer polish';
      const { verifyRendererPolish } = await import('./rendererPolish.mjs');
      await verifyRendererPolish(win, evaluate, wait);
    }
    app.exit(0);
  } catch (e) { console.error(stage, e.stack ?? e); app.exit(1); } finally { clearTimeout(deadline); }
}

assert.equal(process.platform, 'win32', 'This regression requires native Windows hit testing');
// Electron emits ready after its main ESM module has finished evaluating.
if (process.versions.electron) void exercise();
else {
  assert.ok(process.env.ELECTRON_BINARY, 'Set ELECTRON_BINARY to an existing electron.exe');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-sidebar-qa-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|comspec|systemdrive|programfiles.*|temp|tmp)$/i.test(key)));
  Object.assign(env, { APPDATA: profile, LOCALAPPDATA: profile, USERPROFILE: profile, HOME: profile, ELECTRON_ENABLE_LOGGING: '1' });
  try {
    const run = spawnSync(process.env.ELECTRON_BINARY, [fileURLToPath(import.meta.url), ...(polish ? ['--polish'] : []), '--no-first-run',
      '--disable-background-networking', '--user-data-dir=' + profile], { env, cwd: profile, windowsHide: true, encoding: 'utf8', timeout: polish ? 145000 : 50000 });
    if (run.stdout) process.stdout.write(run.stdout);
    if (run.stderr && run.status !== 0) process.stderr.write(run.stderr.slice(-4500));
    if (run.error) throw run.error;
    assert.equal(run.status, 0, 'Window regression failed');
  } finally { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 12, retryDelay: 125 }); }
}
