import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { app, screen } from 'electron';
import { connectPage } from './page.mjs';
import { identify, measurement } from './measure.mjs';
import { exercise } from './scenarios.mjs';
import { openSampler } from './windows.mjs';

export async function run({ win, ipc, report, getDaemon }) {
  const env = process.env, root = env.FLINT_GATE_ROOT;
  assert.equal(fs.realpathSync(app.getAppPath()), fs.realpathSync(fileURLToPath(new URL('../../', import.meta.url))));
  const wc = win.webContents;
  const page = await connectPage(wc);
  const ready = () => page.wait('local renderer and production bridge', () => page.evaluate(() =>
    location.protocol === 'flint:' && location.host === 'app' && !!window.__FLINT_DESKTOP_HOST__?.transport?.invoke &&
    !!document.querySelector('#root [data-testid]')));
  await ready();
  const calibration = [];
  let ping;
  ipc.record(calibration);
  try { ping = await page.rpc('daemon_ping'); } finally { ipc.record(null); }
  assert.ok(calibration.some(e => e.name === 'rpc:daemon_ping'), 'IPC tap missed the ownership probe');
  assert.equal(ping.pong, true);
  const daemon = getDaemon();
  assert.ok(daemon?.pid && daemon.exitCode === null && daemon.spawnargs.includes('--stdio'));
  assert.equal(ping.pid, daemon.pid, 'Ping is not from the newly spawned staged daemon');
  report.lifecycle.pingPid = ping.pid;
  console.log('[perf] Verified staged daemon PID ' + ping.pid);
  for (const key of ['userData', 'sessionData']) assert.equal(app.getPath(key), env.FLINT_ELECTRON_USER_DATA_DIR);
  assert.equal((await page.rpc('get_system_info')).homeDir, env.HOME);
  assert.equal(path.resolve(await page.evaluate(() => window.__FLINT_DESKTOP_HOST__.path.appDataDir())), env.FLINT_DATA_DIR);

  // If the first navigation beat CDP registration, start a new real document;
  // never install the probe late and silently miss cached RAF function references.
  if (!await page.evaluate(() => window.__flintPerf?.installedWhileLoading)) {
    const loaded = once(wc, 'did-finish-load');
    wc.reload();
    await loaded;
    await ready();
  }
  await page.verifyProbe();
  report.loaded = await page.evaluate(async () => {
    const entry = document.querySelector('script[type="module"][src]').src;
    if (new URL(entry).origin !== location.origin) throw new Error('Nonlocal renderer entry');
    async function digest(url) {
      const response = await fetch(url);
      if (!response.ok) throw new Error('Cannot verify renderer asset');
      const bytes = await crypto.subtle.digest('SHA-256', await response.arrayBuffer());
      return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
    }
    return { entry, indexHash: await digest(location.href), entryHash: await digest(entry) };
  });
  assert.equal(report.loaded.indexHash, env.FLINT_PERF_INDEX_HASH);
  assert.equal(report.loaded.entryHash, env.FLINT_PERF_ENTRY_HASH);

  win.setContentSize(1280, 800);
  win.show();
  // 'complete' on Windows launches a transient GPU-info collection process.
  // Verify the actual renderer's adapter without running that collector in a sample.
  const gpu = await app.getGPUInfo('basic');
  const features = app.getGPUFeatureStatus();
  assert.match(features.gpu_compositing, /^enabled/, 'Hardware GPU compositing is required');
  const glRenderer = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const gl = canvas.getContext('webgl', { failIfMajorPerformanceCaveat: true });
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    const name = info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return name;
  });
  assert.ok(glRenderer, 'No hardware renderer identity');
  assert.doesNotMatch(glRenderer, /swiftshader|llvmpipe|warp\b|basic render driver|software rasterizer/i, 'Software GPU found');
  const display = screen.getDisplayMatching(win.getBounds());
  report.machine = { windows: os.release(), arch: process.arch, cpu: os.cpus()[0].model, logicalCpus: os.cpus().length,
    electron: process.versions.electron, chrome: process.versions.chrome, contentSize: win.getContentSize(),
    scaleFactor: display.scaleFactor, displayFrequency: display.displayFrequency,
    gpuCompositing: features.gpu_compositing, glRenderer, gpuDevice: gpu.gpuDevice };
  const pids = identify(wc, ping.pid);
  const sampler = openSampler();
  try {
    const warm = await sampler.snapshot(pids);
    fs.writeFileSync(path.join(root, 'daemon-identity'), warm.processes.daemon[0].creationTicks);
    await sleep(7000); // Exclude startup's delayed maintenance and sampler warm-up.
    // Acquire focus after the sampler and delayed startup work, once. Never
    // force focus back during a measured scene or disguise a lost-focus sample.
    win.focus();
    wc.focus();
    await page.wait('visible focused main window', async () => win.isVisible() && win.isFocused() &&
      await page.evaluate(() => document.hasFocus() && !document.hidden));
    const callbacks = await page.evaluate(async () => {
      window.__flintPerf.begin(false);
      await new Promise(resolve => requestAnimationFrame(resolve));
      return window.__flintPerf.end().appRafCallbacks;
    });
    assert.ok(callbacks >= 1, 'RAF tap missed the warm-up callback');
    await exercise({ page, win, root, measure: measurement({ page, win, daemonPid: ping.pid, sampler, ipc, report }) });
    assert.deepEqual(report.lifecycle.spawns, [ping.pid]);
    assert.equal((await page.rpc('daemon_ping')).pid, ping.pid);
    assert.deepEqual(report.errors, []);
  } finally { await sampler.close(); }
  report.completed = true;
}
