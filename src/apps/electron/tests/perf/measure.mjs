import assert from 'node:assert/strict';
import { app } from 'electron';

export function identify(wc, daemon) {
  const processes = app.getAppMetrics();
  // Chromium may briefly retain retired GPU helper entries. Only take live PIDs
  // from this app's inventory; never discover processes by executable name.
  const gpu = [...new Set(processes.filter(p => p.type === 'GPU').map(p => p.pid))].filter(pid => {
    try { process.kill(pid, 0); return true; }
    catch (e) { if (e.code === 'ESRCH') return false; throw e; }
  }).sort((a, b) => a - b);
  assert.ok(gpu.length, 'Missing GPU process in this Electron instance');
  const renderer = wc.getOSProcessId();
  assert.ok(processes.some(p => p.type === 'Tab' && p.pid === renderer), 'Renderer not owned by this Electron');
  assert.ok(processes.some(p => p.type === 'Browser' && p.pid === process.pid), 'Browser PID mismatch');
  return { renderer: [renderer], gpu, main: [process.pid], daemon: [daemon] };
}

// Map renderer performance.now() to main performance.now() using the best CDP
// round trip. IPC uses the main clock; every OS read retains its request bracket.
async function clockSync(page) {
  let best;
  for (let i = 0; i < 5; i++) {
    const fromMs = performance.now();
    const rendererMs = await page.evaluate(() => performance.now());
    const toMs = performance.now();
    const pair = { fromMs, rendererMs, toMs, rttMs: toMs - fromMs, offsetMs: (toMs + fromMs) / 2 - rendererMs };
    if (!best || pair.rttMs < best.rttMs) best = pair;
  }
  return best;
}

async function chromiumMetrics(page) {
  const { metrics } = await page.send('Performance.getMetrics');
  return Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
}

export function measurement({ page, win, daemonPid, sampler, ipc, report }) {
  const wc = win.webContents;
  const foreground = () => win.isVisible() && !win.isMinimized() && win.isFocused();
  return async function measure(name, kind, action) {
    assert.ok(foreground(), name + ': window is not visible and focused');
    await page.verifyProbe();
    const pids = identify(wc, daemonPid);
    const clock = await clockSync(page);
    const before = await chromiumMetrics(page);
    const os = [await sampler.snapshot(pids)];
    let running = true, timer, pending, samplingError;
    const windowEvents = [];
    const lost = () => { windowEvents.push({ atMs: performance.now(), focused: win.isFocused(), visible: win.isVisible() }); };
    const events = [];
    function tick() {
      if (running) timer = setTimeout(() => {
        pending = sampler.snapshot(pids).then(s => { os.push(s); tick(); }, e => { samplingError = e; });
      }, 1000);
    }
    for (const event of ['blur', 'hide', 'minimize']) win.on(event, lost);
    ipc.record(events);
    try {
      await page.evaluate(probe => window.__flintPerf.begin(probe), kind !== 'idle');
      tick();
      const evidence = await action();
      const renderer = await page.evaluate(() => window.__flintPerf.end());
      running = false;
      clearTimeout(timer);
      await pending;
      if (samplingError) throw samplingError;
      os.push(await sampler.snapshot(pids));
      const after = await chromiumMetrics(page);
      const startMs = renderer.startMs + clock.offsetMs, endMs = renderer.endMs + clock.offsetMs;
      assert.ok(foreground() && !windowEvents.length && renderer.foreground && !renderer.foregroundEvents.length,
        name + ': lost foreground: ' + JSON.stringify({ windowEvents, rendererEvents: renderer.foregroundEvents,
          mainFocused: win.isFocused(), visible: win.isVisible(), rendererFocused: renderer.foreground }));
      assert.deepEqual(identify(wc, daemonPid), pids, 'Process changed during ' + name);
      assert.ok(endMs > startMs);
      if (kind === 'idle') assert.ok(endMs - startMs >= 15_000 && endMs - startMs <= 20_000, 'Invalid steady-state duration');
      else assert.ok(renderer.probeFrameTimes.length >= 2, 'No foreground frame intervals during ' + name);
      assert.equal(await page.element('[data-testid="app-error-boundary"]'), false, 'Renderer error boundary');
      const arrivals = events.concat(renderer.pushes.map(e => ({ ...e, atMs: e.atMs + clock.offsetMs })));
      delete renderer.pushes;
      report.scenarios.push({ name, kind, startMs, endMs, clock, renderer, os, cdp: { before, after },
        ipc: arrivals.filter(e => e.atMs >= startMs && e.atMs < endMs).sort((a, b) => a.atMs - b.atMs), evidence });
      console.log('[perf] sampled ' + name + ' (' + ((endMs - startMs) / 1000).toFixed(2) + ' s)');
    } finally {
      running = false;
      clearTimeout(timer);
      ipc.record(null);
      for (const event of ['blur', 'hide', 'minimize']) win.off(event, lost);
      await pending;
    }
  };
}
