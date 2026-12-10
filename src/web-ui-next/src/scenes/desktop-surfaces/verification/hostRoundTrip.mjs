// Optional pre-integration gate. This is a test page, not the application bootstrap:
// use the built desktop host and daemon, this lane's current renderer sources,
// Chromium's synthetic mic and a loopback STT fixture. No build or real API key.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sandboxEnv, resolveDaemon, seed, shell } from '../../../../tests/electron/sandbox.mjs';

const here = fileURLToPath(import.meta.url);
const suite = path.dirname(here);
const source = path.resolve(suite, '../../..');
const require = createRequire(import.meta.url);
const transcript = 'flinnt dictation';

function rendererModules() {
  const ts = require('typescript');
  const files = ['daemon-sdk/hostBridge', 'daemon-sdk/rpcClient', 'daemon-sdk/eventStream', 'daemon-sdk/types/common',
    ...['desktopCards', 'voice', 'toolbar'].map(f => 'daemon-sdk/domains/desktop-surfaces/' + f),
    ...['toolbarMode', 'voice/wav', 'voice/recorder', 'voice/dictation', 'voice/voiceRuntime'].map(f => 'domains/desktop-surfaces/' + f)];
  return new Map(files.map(f => {
    const { outputText } = ts.transpileModule(fs.readFileSync(path.join(source, f + '.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return ['/src/' + f, outputText.replace(/(['"])@\//g, '$1/src/')];
  }));
}

async function launch() {
  const daemon = resolveDaemon();
  const electron = createRequire(path.join(shell, 'package.json'))('electron');
  const modules = rendererModules(), key = randomUUID(), uploads = [];
  const dir = fs.mkdtempSync(path.join(suite, '.qa-host-'));
  let child;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/audio/transcriptions' && req.headers.authorization === 'Bearer ' + key) {
      try {
        const chunks = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; assert.ok(size < 1024 * 1024); chunks.push(chunk); }
        const form = Buffer.concat(chunks);
        const start = form.indexOf('RIFF');
        assert.ok(start >= 0);
        const wav = form.subarray(start);
        assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
        assert.equal(wav.readUInt16LE(20), 1);
        assert.equal(wav.readUInt16LE(22), 1);
        assert.equal(wav.readUInt32LE(24), 16000);
        assert.equal(wav.readUInt16LE(34), 16);
        const bytes = wav.readUInt32LE(40);
        assert.ok(bytes > 16000 && bytes <= wav.length - 44);
        uploads.push(bytes);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: transcript }));
      } catch { res.writeHead(422); res.end('invalid fixture audio'); }
    } else if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>Flint desktop surface gate</title><textarea id="draft">Draft: </textarea>');
    } else if (req.method === 'GET' && modules.has(req.url)) {
      res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(modules.get(req.url));
    } else { res.writeHead(404); res.end(); }
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const site = 'http://127.0.0.1:' + server.address().port;
    const env = { ...sandboxEnv(dir, daemon), FLINT_UI_NEXT_URL: site, FLINT_UI_NEXT: '1' };
    seed(dir, env);
    const cfg = JSON.parse(fs.readFileSync(env.FLINT_CONFIG_PATH, 'utf8'));
    cfg.app.ai_experience = { voice_input: { provider: 'cloud', cloud_model_id: 'fixture', cloud_api_key: key,
      cloud_base_url: site + '/v1', correction_enabled: true, enabled: true } };
    fs.writeFileSync(env.FLINT_CONFIG_PATH, JSON.stringify(cfg));
    fs.writeFileSync(path.join(env.FLINT_ELECTRON_USER_DATA_DIR, 'flint-window-state.json'),
      JSON.stringify({ width: 1024, height: 720, maximized: false }));
    child = spawn(electron, [here, '--ui-next', '--user-data-dir=' + env.FLINT_ELECTRON_USER_DATA_DIR,
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-background-networking',
      '--disable-component-update', '--no-first-run'], { env, cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', c => { log = (log + c).slice(-16000); });
    const [code] = await once(child, 'close', { signal: AbortSignal.timeout(40_000) });
    assert.equal(code, 0, log.replaceAll(key, '[fixture]'));
    assert.match(log.replaceAll(key, '[fixture]'), /PASS desktop host round trip/);
    assert.equal(uploads.length, 1);
    console.log('PASS native toolbar restore/persistence; synthetic mic → real daemon → loopback STT → vocabulary correction → target draft (' +
      uploads[0] + ' PCM bytes, no submission)');
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill('SIGKILL');
      await closed;
    }
    server.closeAllConnections(); server.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
}

async function startHost() {
  const { app, session } = await import('electron');
  const env = process.env, root = env.FLINT_GATE_ROOT;
  assert.ok(root && path.dirname(root) === suite && path.basename(root).startsWith('.qa-host-'));
  for (const key of ['HOME', 'FLINT_CONFIG_PATH', 'FLINT_DATA_DIR', 'FLINT_ELECTRON_USER_DATA_DIR']) assert.ok(env[key]?.startsWith(root + path.sep));
  for (const [name, dir] of Object.entries({ home: env.HOME, appData: env.APPDATA, userData: env.FLINT_ELECTRON_USER_DATA_DIR,
    sessionData: env.FLINT_ELECTRON_USER_DATA_DIR, crashDumps: env.TEMP })) app.setPath(name, dir);
  app.once('ready', () => session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    ({ url }, respond) => respond({ cancel: !url.startsWith(env.FLINT_UI_NEXT_URL + '/') })));
  const created = once(app, 'browser-window-created');
  await import(pathToFileURL(path.join(shell, 'dist/main.js')).href);
  return { app, created };
}

async function exercise({ app, created }) {
  const [, win] = await created;
  const wc = win.webContents;
  if (!wc.getURL() || wc.isLoadingMainFrame()) await once(wc, 'did-finish-load');
  assert.equal(wc.getURL(), process.env.FLINT_UI_NEXT_URL + '/');
  const before = win.getNormalBounds();
  const evalJS = script => wc.executeJavaScript(script, true);
  const modes = await evalJS(`(async () => {
    const { ToolbarModeController } = await import('/src/domains/desktop-surfaces/toolbarMode');
    const c = window.fixtureToolbar = new ToolbarModeController();
    if (!await c.enter() || !await c.setExpanded(false)) throw Error(c.getSnapshot().error);
    return c.getSnapshot().mode;
  })()`);
  assert.equal(modes, 'compact');
  assert.ok(win.getBounds().height < before.height && win.isAlwaysOnTop());
  await delay(450); // beyond the production 250 ms geometry persistence debounce
  const disk = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'flint-window-state.json'), 'utf8'));
  assert.equal(disk.width, before.width); assert.equal(disk.height, before.height);
  assert.ok(await evalJS('window.fixtureToolbar.exit()'));
  assert.deepEqual(win.getNormalBounds(), before);
  const result = await evalJS(`(async () => {
    const { VoiceDictation } = await import('/src/domains/desktop-surfaces/voice/dictation');
    const { desktopVoicePorts, readCapturePreferences } = await import('/src/domains/desktop-surfaces/voice/voiceRuntime');
    const { voiceDomain } = await import('/src/daemon-sdk/domains/desktop-surfaces/voice');
    const settings = await readCapturePreferences(new AbortController().signal);
    if (!settings.enabled || settings.provider !== 'cloud' || settings.modelId !== 'fixture') throw Error('Fixture config not active');
    await voiceDomain.addVocabulary([{term:'Flint', aliases:['flinnt']}]);
    const d = new VoiceDictation(desktopVoicePorts), input = document.querySelector('#draft');
    const target = {sessionId:'fixture-session', draftKey:input.id};
    const accepts = t => t.sessionId === target.sessionId && t.draftKey === input.id;
    let sends = 0;
    d.bind({ target, settings, accepts, onInsertDraft: (t, text) => {
      if (!accepts(t)) throw Error('Invalid destination');
      input.value += text;
    }, onSubmit: () => { sends++; } });
    try {
      await d.start();
      if (d.getSnapshot().phase !== 'recording') throw Error(d.getSnapshot().message || 'Capture did not start');
      await new Promise(resolve => setTimeout(resolve, 1150));
      await d.finish('draft');
      return { sent:sends, draft:input.value, raw:d.getSnapshot().original, issue:d.getSnapshot().message };
    } finally { d.bind(null); }
  })()`);
  assert.equal(result.sent, 0);
  assert.equal(result.draft, 'Draft: Flint dictation', result.issue);
  assert.equal(result.raw, transcript);
  console.log('PASS desktop host round trip');
}

if (!process.versions.electron) await launch();
else {
  // Register production ready handlers before Electron emits ready.
  const host = await startHost();
  exercise(host).catch(e => console.error(e.stack ?? e)).finally(() => host.app.quit());
}
