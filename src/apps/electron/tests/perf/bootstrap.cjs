// electron --require: install isolation and observation synchronously, before the
// real package entry registers its privileged scheme. No replacement main/preload.
const assert = require('node:assert/strict');
const { channel } = require('node:diagnostics_channel');
const fs = require('node:fs');
const path = require('node:path');
const { app, ipcMain, session } = require('electron');

const env = process.env, root = env.FLINT_GATE_ROOT;
assert.equal(process.platform, 'win32');
assert.equal(root, process.cwd());
assert.match(path.basename(root), /^flint-electron-gate-/);
assert.equal(fs.readFileSync(path.join(root, 'perf-run-id'), 'utf8'), env.FLINT_PERF_RUN_ID);
for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'FLINT_DATA_DIR',
  'FLINT_HOME_DIR', 'FLINT_CONFIG_PATH', 'OPENBITFUN_USER_ROOT', 'OPENBITFUN_HOME', 'FLINT_ELECTRON_USER_DATA_DIR']) {
  const relative = path.relative(root, fs.realpathSync(env[key]));
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), key + ' escaped sandbox');
}
const stagedDaemon = fs.realpathSync(path.resolve(__dirname, '../../dist/bin/flint-daemon.exe'));
assert.equal(env.FLINT_DAEMON_BIN, stagedDaemon);
assert.ok(!env.FLINT_ELECTRON_QA_HEADLESS && !env.FLINT_RENDERER_URL && !app.commandLine.hasSwitch('disable-gpu'));
for (const [name, dir] of Object.entries({ home: env.HOME, appData: env.APPDATA,
  userData: env.FLINT_ELECTRON_USER_DATA_DIR, sessionData: env.FLINT_ELECTRON_USER_DATA_DIR,
  logs: env.FLINT_SESSION_LOG_DIR, crashDumps: env.TEMP })) app.setPath(name, dir);

const report = { schema: 1, runId: env.FLINT_PERF_RUN_ID, epochMs: performance.timeOrigin,
  lifecycle: { spawns: [], exits: [] }, scenarios: [], blockedRequests: 0, errors: [], completed: false };
const recordFailure = e => { report.failure ??= e.stack || String(e); };
let daemon;
channel('child_process').subscribe(({ process: child }) => child.once('spawn', () => {
  if (path.resolve(child.spawnfile) !== stagedDaemon) return;
  daemon = child;
  report.lifecycle.spawns.push(child.pid);
  fs.appendFileSync(path.join(root, 'daemon-pids'), child.pid + '\n');
  child.once('exit', (code, signal) => {
    report.lifecycle.exits.push({ pid: child.pid, code, signal, forced: child.killed });
  });
}));
app.on('will-quit', () => fs.writeFileSync(path.join(root, 'perf-result.json'), JSON.stringify(report)));

const guarded = new WeakSet();
function guard(s) {
  if (guarded.has(s)) return;
  guarded.add(s);
  s.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (request, next) => {
    const cancel = new URL(request.url).origin !== 'http://127.0.0.1:' + env.FLINT_GATE_PORT;
    if (cancel) report.blockedRequests++;
    next({ cancel });
  });
}
app.on('session-created', guard);
app.once('ready', () => {
  guard(session.defaultSession);
  session.defaultSession.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, 'events.cjs') });
});

// Count renderer -> main arrivals. Observe registrations, but never replace the
// return value, await a production handler, replay a call or log its payload.
function observeIpc() {
  let contents, recording = null;
  function note(name) {
    if (recording) recording.push({ atMs: performance.now(), name });
  }
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => handle(channel, function (event, ...args) {
    if (recording && event.sender === contents && channel.startsWith('flint:')) {
      note(channel === 'flint:transport:invoke' ? 'rpc:' + args[0] : channel);
    }
    return listener.call(this, event, ...args);
  });
  return {
    bind(wc) {
      contents = wc;
      wc.on('ipc-message', (_e, channel) => { if (channel.startsWith('flint:')) note(channel); });
    },
    record(events) { recording = events; },
  };
}

const ipc = observeIpc();
const timeout = setTimeout(() => { recordFailure('No production main window after 40 seconds'); app.quit(); }, 40000);
app.once('browser-window-created', (_event, win) => {
  clearTimeout(timeout);
  const wc = win.webContents;
  ipc.bind(wc);
  wc.on('preload-error', (_e, _p, error) => report.errors.push('preload: ' + error.message));
  wc.on('render-process-gone', (_e, details) => report.errors.push('renderer: ' + details.reason));
  void import('./host.mjs').then(({ run }) => run({ win, ipc, report, getDaemon: () => daemon })).catch(recordFailure).finally(() => app.quit());
});
let quitting = false;
app.once('before-quit', () => { quitting = true; });
const parent = require('node:net').connect(env.FLINT_PERF_CONTROL);
parent.on('error', recordFailure);
parent.once('close', () => {
  if (!quitting) { recordFailure('Launcher disconnected'); app.quit(); }
});
app.once('quit', () => parent.destroy());
console.log('[perf] Sandbox hooks installed before production main');
