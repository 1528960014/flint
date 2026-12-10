// Optional integration check, no build/install. Uses the already-built Electron
// preload, a temporary profile, synthetic Chromium audio, and NO daemon/profile
// credentials or system microphone. Run with Node, not via the renderer barrel.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const here = fileURLToPath(import.meta.url);
const base = path.resolve(path.dirname(here), '../../../..');
const shell = path.resolve(base, '../apps/electron');
const source = path.join(base, 'src');
const require = createRequire(path.join(base, 'package.json'));
const temp = process.env.FLINT_SURFACE_SMOKE_ROOT;

function launch() {
  const bin = createRequire(path.join(shell, 'package.json'))('electron');
  const dir = fs.mkdtempSync(path.join(path.dirname(here), '.qa-'));
  const env = { ...process.env, FLINT_SURFACE_SMOKE_ROOT: dir, HOME: dir, TEMP: dir, TMP: dir,
    APPDATA: dir, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const child = spawnSync(bin, [here, '--user-data-dir=' + dir, '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream', '--disable-background-networking', '--disable-component-update', '--no-first-run'],
      { env, cwd: dir, windowsHide: true, timeout: 25_000, encoding: 'utf8' });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stdout + '\n' + child.stderr);
    assert.match(child.stdout, /PASS real preload/);
    console.log(child.stdout.trim());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
}

async function run() {
  assert.equal(path.dirname(temp), path.dirname(here));
  const { app, BrowserWindow } = await import('electron');
  for (const key of ['home', 'appData', 'userData', 'sessionData', 'crashDumps']) app.setPath(key, temp);
  const ts = require('typescript');
  // Serve *only* these renderer modules, in memory, on a private loopback port.
  const files = [
    'daemon-sdk/domains/desktop-surfaces/desktopCards', 'daemon-sdk/domains/desktop-surfaces/voice',
    'daemon-sdk/hostBridge', 'daemon-sdk/eventStream', 'daemon-sdk/rpcClient', 'daemon-sdk/types/common',
    'scenes/desktop-surfaces/cards/customCardDocument',
    'domains/desktop-surfaces/voice/wav', 'domains/desktop-surfaces/voice/recorder',
  ];
  const modules = new Map(files.map(file => {
    const result = ts.transpileModule(fs.readFileSync(path.join(source, file + '.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return ['/mod/' + file, result.outputText.replace(/(['"])@\//g, '$1/mod/')];
  }));
  const server = http.createServer((req, res) => {
    const route = req.url.split('?')[0];
    if (route === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>Flint fixture</title>'); }
    else if (modules.has(route)) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(modules.get(route)); }
    else { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const site = 'http://127.0.0.1:' + server.address().port;
  const windows = [];
  await app.whenReady();
  const deadline = setTimeout(() => { console.error('Native smoke deadline exceeded'); app.exit(1); }, 17_000);
  async function open(role, label, query = '') {
    const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: false, preload: path.resolve(shell, 'dist/preload.js'),
      additionalArguments: ['--flint-window-label=' + label, '--flint-window-role=' + role, '--flint-bridge-site=' + site] } });
    windows.push(win);
    await win.loadURL(site + '/' + query);
    return win.webContents;
  }
  try {
    const card = await open('desktop-card', 'desktop-card-a', '?openbitfunWindow=desktop-card&cardId=a');
    const role = 'import("/mod/daemon-sdk/domains/desktop-surfaces/desktopCards").then(m => m.getDesktopSurfaceRole())';
    assert.deepEqual(await card.executeJavaScript(role), { kind: 'desktop-card', cardId: 'a' });
    await card.executeJavaScript(`(async () => {
      const m = await import('/mod/scenes/desktop-surfaces/cards/customCardDocument');
      const frame = document.createElement('iframe');
      frame.sandbox = 'allow-scripts';
      frame.allow = m.customFrameFeatures;
      frame.srcdoc = m.buildCustomCardDocument('<p id="v">waiting</p><script>openbitfunCard.onData(p=>document.querySelector("#v").textContent=p.data.unit)</script>', {}, false);
      frame.onload = () => frame.contentWindow.postMessage(m.snapshotMessage({card:{id:'a',title:'Meter'},data:{unit:'received'}}),'*');
      document.body.append(frame);
    })()`);
    let snapshot;
    for (let i = 0; i < 60; i++) {
      const guest = card.mainFrame.frames[0]?.frames[0];
      if (guest) snapshot = await guest.executeJavaScript('({ value:document.querySelector("#v")?.textContent, origin:self.origin, bridge:typeof window.__FLINT_DESKTOP_HOST__ })');
      if (snapshot?.value === 'received') break;
      await delay(50);
    }
    assert.deepEqual(snapshot, { value: 'received', origin: 'null', bridge: 'undefined' });
    await card.executeJavaScript('history.replaceState(null,"","?openbitfunWindow=desktop-card&cardId=b")');
    assert.deepEqual(await card.executeJavaScript(role), { kind: 'restricted' });

    const main = await open('main', 'main');
    assert.deepEqual(await main.executeJavaScript(role), { kind: 'main' });
    const clip = await main.executeJavaScript(`(async () => {
      const m = await import('/mod/domains/desktop-surfaces/voice/recorder');
      let samples = 0;
      const capture = await m.startVoiceRecording({onLevel: () => samples++, maxSeconds: 5});
      await new Promise(resolve => setTimeout(resolve, 1150));
      const clip = await capture.finish();
      const wav = atob(clip.audioBase64), u = Uint8Array.from(wav.slice(0,44), c => c.charCodeAt(0)), view = new DataView(u.buffer);
      return {durationMs: clip.durationMs, samples, rate:view.getUint32(24,true), channels:view.getUint16(22,true),
        bits:view.getUint16(34,true), bytes:wav.length, tag:wav.slice(0,4)};
    })()`, true);
    assert.equal(clip.rate, 16000); assert.equal(clip.channels, 1); assert.equal(clip.bits, 16);
    assert.equal(clip.tag, 'RIFF'); assert.ok(clip.samples > 0 && clip.durationMs >= 350 && clip.bytes > 44);
    console.log('PASS real preload roles, opaque live custom card, fake-device capture → WAV:', JSON.stringify(clip));
  } finally {
    clearTimeout(deadline);
    for (const win of windows) if (!win.isDestroyed()) win.destroy();
    server.close();
  }
}

if (process.versions.electron) {
  const { app } = await import('electron');
  // Nothing in this harness starts main-shell bootstrap or the daemon.
  run().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
} else launch();
