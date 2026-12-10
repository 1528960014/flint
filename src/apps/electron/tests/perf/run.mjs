import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import electron from 'electron';
import { createRoot, sandboxEnv, seed, shell } from '../regression/sandbox.mjs';
import { startModelServer } from '../regression/model-server.mjs';
import { markdown, names, summarize } from './report.mjs';
import { deadline, powershell } from './windows.mjs';

assert.equal(process.platform, 'win32', 'A local interactive Windows desktop is required');
const repo = path.resolve(shell, '../../..');
const args = process.argv.slice(2).filter(a => a !== '--');
assert.ok(!args.length || (args.length === 2 && args[0] === '--out'), 'Usage: perf:baseline [--out EXISTING_DIRECTORY]');

const within = (dir, file) => {
  const rel = path.relative(dir, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
};
function safeParent(p) {
  const dir = path.resolve(p);
  const env = process.env;
  const forbidden = [repo, env.FLINT_DATA_DIR, env.FLINT_HOME_DIR, env.OPENBITFUN_USER_ROOT, env.OPENBITFUN_HOME,
    env.APPDATA && path.join(env.APPDATA, 'flint'), env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'flint'),
    env.USERPROFILE && path.join(env.USERPROFILE, '.flint')].filter(Boolean);
  const check = d => assert.ok(!d.split(path.sep).some(part => ['flint', '.flint'].includes(part.toLowerCase())) && !d.startsWith('\\\\') && !forbidden.some(f => within(path.resolve(f), d)),
    'Choose a local output/TEMP directory outside the checkout and product storage');
  check(dir);
  // Refuse junctions before descending through them; never overwrite an earlier report.
  let current = path.parse(dir).root;
  for (const part of dir.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const st = fs.lstatSync(current);
    assert.ok(!st.isSymbolicLink() && st.isDirectory(), 'Output/TEMP must be an existing directory without junctions');
  }
  const real = fs.realpathSync.native(dir);
  check(real);
  return real;
}

function artifact(file) {
  return { file, sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
}
const index = path.join(repo, 'dist', 'index.html');
const tag = fs.readFileSync(index, 'utf8').match(/<script\b[^>]*>/gi)?.find(t =>
  /\btype=["']module["']/i.test(t) && /\bsrc=["']/i.test(t));
assert.ok(tag, 'Missing built renderer module entry');
const entry = path.resolve(path.dirname(index), tag.match(/\bsrc=["']([^"']+)["']/i)[1].replace(/^\/+/, ''));
assert.ok(within(path.dirname(index), entry), 'Entry is outside built renderer');
const daemon = fs.realpathSync(path.join(shell, 'dist/bin/flint-daemon.exe'));
const artifacts = Object.fromEntries(Object.entries({ main: path.join(shell, 'dist/main.js'),
  preload: path.join(shell, 'dist/preload.js'), daemon, index, entry }).map(([k, f]) => [k, artifact(f)]));
const tmp = safeParent(os.tmpdir());
const out = fs.mkdtempSync(path.join(args.length ? safeParent(args[1]) : tmp, 'flint-perf-baseline-'));
const root = createRoot();
const id = randomUUID();
const startedAt = new Date().toISOString();
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const exists = name => fs.existsSync(path.join(root, name));
const alive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (e) { if (e.code === 'ESRCH') return false; throw e; }
};

// Crash-only recovery. Pin a Windows process handle, verify its parent, exact image
// and lifetime before terminating. Never enumerate/kill Flint by name or use taskkill /T.
function reap(pid, parent, env, ticks) {
  const script = [
    "$ErrorActionPreference='Stop'",
    "try {$p=[Diagnostics.Process]::GetProcessById([int]$env:PERF_PID)} catch [ArgumentException] {exit 0}",
    "try { $null=$p.Handle; if ($p.HasExited) {exit 0}",
    "$info=Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.Id)",
    "if ($info.ParentProcessId -ne [int]$env:PERF_PARENT -or $p.MainModule.FileName -ine $env:FLINT_DAEMON_BIN) {exit 3}",
    "$t=$p.StartTime.ToUniversalTime(); if ($t -lt [datetime]::Parse($env:PERF_START).ToUniversalTime()) {exit 4}",
    "if ($env:PERF_TICKS -and $t.Ticks.ToString() -ne $env:PERF_TICKS) {exit 5}",
    "$p.Kill(); if (!$p.WaitForExit(3000)) {exit 6} } finally {$p.Dispose()}",
  ].join('\n');
  const p = spawnSync(powershell(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 12000, cwd: root, env: { ...env, PERF_PID: String(pid), PERF_PARENT: String(parent),
      PERF_TICKS: ticks, PERF_START: startedAt }, encoding: 'utf8' });
  assert.equal(p.status, 0, 'Emergency cleanup could not verify/stop run-owned PID ' + pid);
}

// GUI-subsystem electron.exe does not reliably inherit fd 0 on Windows.
// A per-run local pipe delivers parent death/interrupt without polling the UI.
const controlPath = '\\\\.\\pipe\\flint-perf-' + id;
const peers = new Set();
const control = net.createServer(socket => {
  peers.add(socket);
  socket.on('error', () => {});
  socket.once('close', () => peers.delete(socket));
});
const disconnect = () => { if (control.listening) control.close(); for (const s of peers) s.destroy(); };
let child, closed, env, server, report, tail = '';
const failures = [];
const stop = new AbortController();
const interrupt = () => stop.abort();
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
try {
  console.log('[perf] Output: ' + out);
  await new Promise((resolve, reject) => control.once('error', reject).listen(controlPath, resolve));
  server = await startModelServer(); // Binds 127.0.0.1:0, never forwards.
  env = sandboxEnv(root, daemon, server.port);
  delete env.FLINT_ELECTRON_QA_HEADLESS;
  Object.assign(env, { FLINT_PERF_RUN_ID: id, FLINT_PERF_CONTROL: controlPath, FLINT_PERF_INDEX_HASH: artifacts.index.sha256, FLINT_PERF_ENTRY_HASH: artifacts.entry.sha256 });
  fs.writeFileSync(path.join(root, 'perf-run-id'), id, { flag: 'wx' });
  seed(root, env);
  const config = JSON.parse(fs.readFileSync(env.FLINT_CONFIG_PATH, 'utf8'));
  config.font = { uiSize: { level: 'default' } };
  config.acp_clients = { acpClients: {} }; // No agents, jobs or installed external clients needed.
  fs.writeFileSync(env.FLINT_CONFIG_PATH, JSON.stringify(config));
  child = spawn(electron, ['--require', path.join(shell, 'tests/perf/bootstrap.cjs'), shell, '--ui-legacy',
    '--user-data-dir=' + env.FLINT_ELECTRON_USER_DATA_DIR, '--no-first-run', '--disable-component-update',
    '--disable-background-networking', '--proxy-server=' + env.HTTP_PROXY, '--proxy-bypass-list=localhost;127.0.0.1;[::1]'],
  { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  closed = once(child, 'close');
  closed.catch(() => {});
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input, crlfDelay: Infinity }).on('line', line => {
      tail = (tail + line + '\n').slice(-12000);
      if (line.startsWith('[perf]')) console.log(line);
    });
  }
  const [code, signal] = await deadline(once(child, 'close', { signal: stop.signal }), 240000, 'Electron timed out');
  assert.equal(code, 0, 'Electron failed: ' + (signal ?? code));
} catch (e) { failures.push(e); }
finally {
  // Even an interrupted measurement takes the real graceful shutdown path first.
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    try {
      disconnect();
      try { await deadline(closed, 7000, 'Host did not quit'); }
      catch { child.kill(); await deadline(closed, 5000, 'Cannot stop sandbox Electron'); }
    } catch (e) { failures.push(e); }
  }
  try {
    if (exists('perf-result.json')) report = JSON.parse(read('perf-result.json'));
    if (report?.failure) failures.push(new Error(report.failure));
    const pids = exists('daemon-pids') ? read('daemon-pids').trim().split(/\s+/).map(Number) : [];
    assert.ok(pids.every(p => Number.isSafeInteger(p) && p > 0));
    const until = performance.now() + 3500;
    while (pids.some(alive) && performance.now() < until) await sleep(50);
    const orphans = pids.filter(alive);
    if (orphans.length) {
      failures.push(new Error('Unclean daemon shutdown: ' + orphans.join(', ')));
      for (const pid of orphans) {
        // An observed exit followed by PID reuse is not our process to reap.
        if (report?.lifecycle.exits.some(x => x.pid === pid)) continue;
        reap(pid, child.pid, env, pid === pids[0] && exists('daemon-identity') ? read('daemon-identity') : '');
      }
    }
    assert.ok(report, 'Missing host report');
    assert.equal(report.runId, id);
    assert.equal(report.completed, true, 'Incomplete foreground scenarios');
    assert.deepEqual(report.errors, []);
    assert.deepEqual(pids, [report.lifecycle.pingPid], 'Unexpected restart or different daemon');
    assert.deepEqual(report.lifecycle.spawns, pids);
    assert.deepEqual(report.lifecycle.exits, [{ pid: pids[0], code: 0, signal: null, forced: false }]);
    report.lifecycle.remainingPids = orphans;
    assert.equal(child.pid, report.scenarios[0]?.os[0]?.processes.main[0].pid);
    assert.deepEqual(report.scenarios.map(s => s.name), names);
    for (const s of report.scenarios) assert.equal(s.os[0].processes.daemon[0].pid, pids[0]);
    report.summary = report.scenarios.map(summarize);
  } catch (e) { failures.push(e); }
  disconnect();
  server?.close();
  try { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 }); }
  catch (e) { failures.push(e); }
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}
if (failures.length) {
  const errors = failures.map(e => e.stack || String(e));
  fs.writeFileSync(path.join(out, 'invalid.json'), JSON.stringify({ ...report, valid: false, errors, startedAt, artifacts }, null, 2));
  console.error(errors.join('\n') + '\n' + tail);
  process.exitCode = 1;
} else {
  Object.assign(report, { valid: true, startedAt, artifacts });
  const md = markdown(report);
  fs.writeFileSync(path.join(out, 'baseline.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(out, 'baseline.md'), md);
  console.log(md + '\n[perf] PASS: ' + out);
}
