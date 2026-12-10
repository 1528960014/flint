// Test-only Electron main entry point. Observe the production main/preload; do not stub either.
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { app, ipcMain, net, session } from 'electron';
import { exercise, exerciseUiChat } from './scenarios.mjs';

const env = process.env;
const root = env.FLINT_GATE_ROOT;
assert.ok(root && path.resolve(root) === process.cwd() && path.basename(root).startsWith('flint-electron-gate-'),
  'Run the sandbox launcher, not this Electron entry point directly');
for (const dir of ['FLINT_DATA_DIR', 'FLINT_HOME_DIR', 'FLINT_CONFIG_PATH', 'OPENBITFUN_USER_ROOT',
  'OPENBITFUN_HOME', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'FLINT_ELECTRON_USER_DATA_DIR']) {
  assert.ok(env[dir]?.startsWith(root + path.sep), dir + ' escaped test root');
}
app.setPath('appData', env.APPDATA);
app.setPath('home', env.HOME);
app.setPath('userData', env.FLINT_ELECTRON_USER_DATA_DIR);
app.setPath('sessionData', env.FLINT_ELECTRON_USER_DATA_DIR);
app.setPath('crashDumps', env.TEMP);

const errors = { boundaries: [], pageErrors: [], consoleErrors: [], rpcErrors: [] };
const report = { errors, completed: false };
const resources = env.FLINT_GATE_RESOURCES;
const packagedMain = resources && path.join(resources, 'app.asar', 'dist', 'main.js');
const expectedDaemon = resources
  ? path.join(resources, 'bin', process.platform === 'win32' ? 'flint-daemon.exe' : 'flint-daemon')
  : env.FLINT_DAEMON_BIN;
if (resources) {
  assert.equal(env.FLINT_DAEMON_BIN, undefined, 'Package gate must exercise normal daemon resolution');
  // Only the *test Electron* hosts the package. Point its read-only resources
  // root at the unpacked package before importing production code.
  Object.defineProperty(process, 'resourcesPath', { value: resources });
  const trace = (kind, file) => fs.appendFileSync(path.join(root, 'sources.jsonl'), JSON.stringify({ kind, file }) + '\n');
  const fetch = net.fetch.bind(net);
  const seen = new Set();
  net.fetch = async (url, ...args) => {
    const response = await fetch(url, ...args);
    if (response.ok && typeof url === 'string' && url.startsWith('file:') && !seen.has(url)) {
      seen.add(url);
      trace('renderer', fs.realpathSync(fileURLToPath(url)));
    }
    return response;
  };
  // Electron's sandbox loader reads the window preload in the main process.
  const readFile = fs.promises.readFile.bind(fs.promises);
  fs.promises.readFile = async (file, ...args) => {
    const contents = await readFile(file, ...args);
    if (typeof file === 'string' && path.basename(file) === 'preload.js') trace('preload', path.resolve(file));
    return contents;
  };
  trace('main', packagedMain);
}
let sidecar;
channel('child_process').subscribe(({ process: child }) => child.once('spawn', () => {
  if (path.resolve(child.spawnfile) !== expectedDaemon) return;
  sidecar = child;
  fs.appendFileSync(path.join(root, 'sidecars'), child.pid + '\n');
  child.once('exit', (code, signal) => { report.exit = { code, signal, forced: child.killed }; });
}));

function observe(contents) {
  contents.on('preload-error', (_event, _path, e) => errors.pageErrors.push('preload: ' + e.message));
  contents.on('render-process-gone', (_event, details) => errors.pageErrors.push('renderer: ' + details.reason));
  const dbg = contents.debugger;
  dbg.attach('1.3');
  dbg.on('message', (_event, method, p) => {
    if (method === 'Runtime.exceptionThrown') errors.pageErrors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
    if (method === 'Runtime.consoleAPICalled' && p.type === 'error') {
      errors.consoleErrors.push(p.args.map(a => a.value ?? a.description ?? a.type).join(' '));
    }
    if (method === 'Log.entryAdded' && p.entry.level === 'error') errors.consoleErrors.push(p.entry.source + ': ' + p.entry.text);
  });
  return Promise.all([dbg.sendCommand('Runtime.enable'), dbg.sendCommand('Log.enable')]);
}

let expectedRejection, activeInvokes = 0, lastReply = 0;
const compactReceipts = [];
const register = ipcMain.handle.bind(ipcMain);
// Include background UI invokes, even when the React caller catches a rejected promise.
ipcMain.handle = (channel, listener) => register(channel, channel !== 'flint:transport:invoke' ? listener :
  async (event, command, args) => {
    activeInvokes++;
    try {
      const response = await listener(event, command, args);
      if (!response.ok && !expectedRejection?.(command, args, response)) errors.rpcErrors.push(command + ': ' + response.error);
      if (command === 'compact_session' && response.ok) compactReceipts.push({ ...args.request, result: response.value });
      return response;
    } catch (e) {
      errors.rpcErrors.push(command + ': ' + e.message);
      throw e;
    } finally {
      activeInvokes--;
      lastReply = Date.now();
    }
  });

const smoke = process.argv.includes('--flint-smoke-test');
const uiChat = process.argv.includes('--gate-ui-chat');
const observedDocuments = new Map();
ipcMain.on('gate:watching', ({ sender }) => observedDocuments.set(sender.id, (observedDocuments.get(sender.id) || 0) + 1));
ipcMain.on('gate:boundary', (_event, detail) => errors.boundaries.push(detail));
const ready = once(app, 'browser-window-created');
let instrumentation;
if (!smoke) app.on('web-contents-created', (_e, contents) => {
  instrumentation = observe(contents);
  instrumentation.catch(e => errors.pageErrors.push('debugger: ' + e.message));
});
app.on('will-quit', () => fs.writeFileSync(path.join(root, 'gate.json'), JSON.stringify(report)));
app.once('ready', () => {
  if (!smoke) session.defaultSession.registerPreloadScript({
    type: 'frame', filePath: fileURLToPath(new URL('./boundary.cjs', import.meta.url)),
  });
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (details, next) => next({ cancel: new URL(details.url).origin !== 'http://127.0.0.1:' + env.FLINT_GATE_PORT }));
});

await import(packagedMain ? pathToFileURL(packagedMain).href : '../../dist/main.js');
if (!smoke) void (async () => {
  const [, win] = await ready;
  const wc = win.webContents;
  const evaluate = (fn, arg = null) => wc.executeJavaScript('(' + fn + ')(' + JSON.stringify(arg) + ')', true);
  const wait = async (description, fn) => {
    const end = Date.now() + 15_000;
    do {
      const value = await fn();
      if (value) return value;
      if (errors.boundaries.length || errors.pageErrors.length) break;
      await sleep(80);
    } while (Date.now() < end);
    const diag = await evaluate(() => ({ body: document.body?.innerText.slice(-1800),
      permission: [...document.querySelectorAll('[data-permission-mode]')].map(e => [e.dataset.permissionMode, e.innerText]),
      rows: [...document.querySelectorAll('[data-session-id]')].map(e => e.dataset.sessionId) }));
    throw new Error('Waiting for ' + description + ': ' + JSON.stringify(diag));
  };
  try {
    await instrumentation;
    await wait('production renderer and bridge', () => evaluate(() => location.protocol === 'flint:' &&
      !!window.__FLINT_DESKTOP_HOST__?.transport.invoke && !!document.querySelector('#root [data-testid]')));
    const rpc = (cmd, req = {}) => evaluate(([c, r]) => window.__FLINT_DESKTOP_HOST__.transport.invoke(c, { request: r }), [cmd, req]);
    const firstDocument = observedDocuments.get(wc.id);
    assert.ok(firstDocument, 'Boundary observer missing at startup');
    const ping = await rpc('daemon_ping');
    assert.equal(ping.pong, true);
    assert.equal(ping.pid, sidecar?.pid);
    assert.equal(app.getPath('userData'), env.FLINT_ELECTRON_USER_DATA_DIR);
    assert.equal(app.getPath('sessionData'), env.FLINT_ELECTRON_USER_DATA_DIR);
    assert.equal((await rpc('get_system_info')).homeDir, env.HOME);
    assert.equal(await evaluate(() => window.__FLINT_DESKTOP_HOST__.path.homeDir()), env.HOME);
    assert.equal(path.resolve(await evaluate(() => window.__FLINT_DESKTOP_HOST__.path.appDataDir())), env.FLINT_DATA_DIR);
    await (uiChat ? exerciseUiChat : exercise)({ root, wc, rpc, wait, evaluate, compactReceipts, expectRejection: async (cmd, request, message) => {
      let seen = 0;
      expectedRejection = (c, args, res) => c === cmd && JSON.stringify(args?.request) === JSON.stringify(request)
        && message.test(res.error) && ++seen === 1;
      try { await assert.rejects(rpc(cmd, request), message); assert.equal(seen, 1); }
      finally { expectedRejection = undefined; }
    } });
    assert.equal((await rpc('daemon_ping')).pid, ping.pid);
    // Opening the last tab schedules background queries. Do not race app.quit against
    // their replies, or discard errors just because shutdown has started.
    await wait('renderer RPCs to settle', () => activeInvokes === 0 && Date.now() - lastReply >= 600);
    assert.ok(observedDocuments.get(wc.id) > firstDocument, 'Boundary observer missing after reload');
    assert.equal(await evaluate(() => !!document.querySelector('[data-testid="app-error-boundary"]')), false);
    report.completed = true;
  } catch (e) {
    report.failure = e.stack || String(e);
  } finally {
    app.quit(); // Exercise real before-quit -> stopAndWait; never kill the child on the success path.
  }
})().catch(e => { report.failure = e.stack; app.quit(); });
