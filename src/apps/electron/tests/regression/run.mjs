import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import electron from 'electron';
import { createRoot, modelId, resolveDaemon, sandboxEnv, seed, shell } from './sandbox.mjs';
import { startModelServer, uiTurns } from './model-server.mjs';

const smoke = process.argv[2] === 'smoke';
const uiChat = process.argv[2] === 'ui-chat';
// Smoke can still exercise the next track. Regression targets the shipped composer
// on the legacy track regardless of the user's persisted preferences or dev URLs.
const next = smoke && !process.argv.includes('--ui-legacy') &&
  (process.argv.includes('--ui-next') || /^(1|true|next)$/i.test(process.env.FLINT_UI_NEXT || ''));
// Optional package-resource gate: the test Electron executable loads the
// production ASAR, not an installed Flint.exe or a dev renderer.
function asarContainsFile(asarPath, relPath) {
  if (!fs.statSync(asarPath, { throwIfNoEntry: false })?.isFile()) return false;
  const fd = fs.openSync(asarPath, 'r');
  try {
    const prefix = Buffer.alloc(16);
    if (fs.readSync(fd, prefix, 0, 16, 0) < 16) return false;
    const jsonSize = prefix.readUInt32LE(12);
    const headerBuf = Buffer.alloc(jsonSize);
    if (fs.readSync(fd, headerBuf, 0, jsonSize, 16) < jsonSize) return false;
    let node = JSON.parse(headerBuf.toString('utf8'));
    for (const part of relPath.split('/')) {
      node = node?.files?.[part];
    }
    return Boolean(node && typeof node.size === 'number' && node.size > 0);
  } finally {
    fs.closeSync(fd);
  }
}

const resources = process.env.FLINT_GATE_RESOURCES && fs.realpathSync(process.env.FLINT_GATE_RESOURCES);
const trackDir = next ? 'web-ui-next' : 'web-ui';
const asarIndexRel = `${trackDir}/dist/index.html`;
const hasAsarIndex = resources && asarContainsFile(path.join(resources, 'app.asar'), asarIndexRel);
const index = resources
  ? (hasAsarIndex
      ? path.join(resources, 'app.asar', trackDir, 'dist', 'index.html')
      : path.join(resources, trackDir, 'dist', 'index.html'))
  : path.resolve(shell, next ? '../../web-ui-next/dist/index.html' : '../../../dist/index.html');
if (!hasAsarIndex) {
  assert.ok(fs.statSync(index, { throwIfNoEntry: false })?.isFile(), 'Missing prebuilt renderer: ' + index);
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { if (err.code === 'ESRCH') return false; throw err; }
}
function readPids(root, name) {
  const file = path.join(root, name);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split(/\s+/).map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
}

const daemon = resources
  ? fs.realpathSync(path.join(resources, 'bin', process.platform === 'win32' ? 'flint-daemon.exe' : 'flint-daemon'))
  : resolveDaemon();
const root = createRoot();
let server, child, timeout;
const stop = new AbortController();
const interrupt = () => stop.abort();
process.once('SIGTERM', interrupt);
process.once('SIGINT', interrupt);
try {
  server = await startModelServer();
  const env = sandboxEnv(root, resources ? undefined : daemon, server.port);
  if (resources) env.FLINT_GATE_RESOURCES = resources;
  seed(root, env);
  const args = [path.join(shell, 'tests/regression/host.mjs'), next ? '--ui-next' : '--ui-legacy',
    '--user-data-dir=' + env.FLINT_ELECTRON_USER_DATA_DIR, '--no-first-run',
    '--disable-background-networking', '--disable-component-update',
    '--proxy-server=' + env.HTTP_PROXY, '--proxy-bypass-list=localhost;127.0.0.1;[::1]'];
  if (smoke) args.push('--flint-smoke-test');
  if (uiChat) args.push('--gate-ui-chat');
  console.log('Testing ' + daemon);
  child = spawn(electron, args, { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const pipe of [child.stdout, child.stderr]) {
    pipe.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-100000); });
  }
  const [code, signal] = await Promise.race([once(child, 'close', { signal: stop.signal }), new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error('Electron timed out\n' + output.slice(-6000))), 100_000);
  })]);
  assert.equal(code, 0, 'Electron failed (' + (signal || code) + '):\n' + output.slice(-6000));

  const pids = readPids(root, 'sidecars');
  assert.equal(pids.length, 1, 'Expected exactly one real daemon (no restart)');
  const acpPids = readPids(root, 'acp-pids');
  const owned = [...pids, ...acpPids];
  const deadline = Date.now() + 3000;
  while (owned.some(isAlive) && Date.now() < deadline) await sleep(40);
  assert.deepEqual(owned.filter(isAlive), [], 'Orphaned test process');

  if (resources) {
    const sources = fs.readFileSync(path.join(root, 'sources.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const files = kind => sources.filter(s => s.kind === kind).map(s => s.file);
    assert.deepEqual(files('main'), [path.join(resources, 'app.asar', 'dist', 'main.js')]);
    assert.deepEqual([...new Set(files('preload'))], [path.join(resources, 'app.asar', 'dist', 'preload.js')]);
    const renderer = files('renderer');
    assert.ok(renderer.includes(index) && renderer.some(p => p.endsWith('.js')), 'Renderer index and scripts were not served by the candidate');
    assert.ok(renderer.every(p => p.startsWith(path.dirname(index) + path.sep)), 'File fetch escaped candidate renderer');
    console.log('PASS package sources', JSON.stringify({ main: files('main')[0], preload: files('preload')[0], index, filesServed: renderer.length, daemon }));
  }

  if (smoke) {
    const result = JSON.parse(output.match(/\[FLINT_ELECTRON_SMOKE_RESULT\] (.*)/)?.[1] || 'null');
    assert.ok(result?.ok && result.daemonRunning, 'Missing successful smoke probe');
    assert.equal(result.rpc.daemon_ping.pid, pids[0]);
    assert.equal(result.uiTrack, next ? 'next' : 'legacy');
    console.log('PASS isolated smoke');
  } else {
    const report = JSON.parse(fs.readFileSync(path.join(root, 'gate.json'), 'utf8'));
    if (report.failure) console.error(report.failure);
    assert.deepEqual(report.errors, { boundaries: [], pageErrors: [], consoleErrors: [], rpcErrors: [] });
    assert.ok(report.completed && !report.failure, 'Regression scenarios did not complete');
    assert.deepEqual(report.exit, { code: 0, signal: null, forced: false }, 'Daemon did not shut down gracefully');
    if (uiChat) {
      assert.deepEqual(server.uiCalls, uiTurns.map(({ prompt, model }) => ({ prompt, model })));
      console.log('PASS GUI prompts and visible loopback replies before and after model switch');
    } else {
      assert.ok(acpPids.length, 'Real daemon did not launch the local ACP fixture');
      assert.deepEqual(server.effortRequests, [{ model: modelId, reasoning_effort: 'max' }], 'Ordinary composer turn must reach the HTTP recipient');
      console.log('PASS ordinary composer turn POST /v1/chat/completions', JSON.stringify(server.effortRequests[0]));
      if (process.env.FLINT_GATE_SCREENSHOT) fs.copyFileSync(path.join(root, 'composer-max.png'), process.env.FLINT_GATE_SCREENSHOT);
      for (const kind of ['discovery', 'probe', 'history', 'summary']) assert.ok(server.calls.includes(kind), 'Missing HTTP request: ' + kind);
      console.log('PASS five session types, native RPCs, local model discovery and /compact; zero unexpected errors');
    }
  }
  console.log('PASS lifecycle: daemon PID ' + pids[0] + ' is gone');
} finally {
  clearTimeout(timeout);
  // Emergency cleanup is scoped to this run and happens AFTER the gate; it cannot turn a failure green.
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else child.kill('SIGKILL');
  }
  for (const pid of [...readPids(root, 'sidecars'), ...readPids(root, 'acp-pids')]) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
  server?.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}
