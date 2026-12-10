/* global window, document */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { installSampler } from '../sampler.mjs';
import { LIMITS, summarize } from '../metrics.mjs';
import { workloads } from './drive.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const phase = process.argv[2];
assert.match(phase ?? '', /^[a-z][a-z0-9-]*$/, 'Pass an evidence directory name (e.g. before or after)');
const out = path.join(root, 'docs/polish/lane-D', phase);
// Each evidence run gets a new directory, including failed runs.
await mkdir(path.dirname(out), { recursive: true });
await mkdir(out);
const temp = await mkdtemp(path.join(tmpdir(), 'flint-lane-d-'));
const viewport = { width: 1440, height: 900 };
const report = { phase, viewport, dpr: 1, node: process.version, platform: process.platform,
  limits: { ...LIMITS, maxLongTaskMs: 50 }, chromium: null, scenes: {} };
let server, http, browser;
try {
  server = await createServer({ root, configFile: false, envDir: false, cacheDir: path.join(temp, 'vite'),
    plugins: [react(), tailwind()], resolve: { alias: { '@': path.join(root, 'src') }, dedupe: ['react', 'react-dom'] },
    optimizeDeps: { entries: ['tests/visual/lane-d/index.html'] },
    server: { middlewareMode: true, host: '127.0.0.1', hmr: false, ws: false, watch: null,
      fs: { allow: [root, path.resolve(root, '../../node_modules'), path.join(temp, 'vite')] } } });
  http = httpServer(server.middlewares);
  await new Promise((res, rej) => http.once('error', rej).listen(0, '127.0.0.1', res));
  const origin = 'http://127.0.0.1:' + http.address().port;
  browser = await chromium.launch();
  report.chromium = browser.version();
  for (const [id, work] of Object.entries(workloads)) {
    const r = report.scenes[id] = { status: 'ERROR', errors: [] };
    for (const measure of [false, true]) {
      const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, locale: 'zh-CN', timezoneId: 'UTC',
        reducedMotion: 'no-preference', colorScheme: 'light', serviceWorkers: 'block',
        ...(measure ? { recordVideo: { dir: temp, size: viewport } } : {}) });
      let page;
      try {
        await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        await ctx.routeWebSocket('**/*', () => {});
        if (measure) await ctx.addInitScript(installSampler);
        page = await ctx.newPage();
        page.setDefaultTimeout(20000);
        page.on('pageerror', e => r.errors.push(e.message));
        await page.goto(origin + '/tests/visual/lane-d/index.html?' + id);
        await work.setup(page); await page.waitForLoadState('networkidle'); await page.evaluate(() => document.fonts.ready.then(() => true));
        if (measure) await page.evaluate(() => window.__polish.arm());
        await work.drive(page);
        if (measure) {
          r.raw = await page.evaluate(() => window.__polish.finish());
          r.metrics = summarize(r.raw);
          if (r.metrics.longTasks?.longestMs > 50) r.errors.push('Long Task > 50ms');
          r.status = r.errors.length || r.metrics.failures.length ? 'FAIL' : 'PASS';
          r.workload = await work.inspect(page); // outside the timed window
          if (id === 'terminal') r.renderer = r.workload.renderer;
        }
      } catch (e) { r.errors.push((measure ? 'capture: ' : 'warmup: ') + e.message); }
      finally {
        if (measure) await page?.screenshot({ path: path.join(out, id + '.png'), timeout: 8000 }).catch(e => r.errors.push(e.message));
        const video = page?.video();
        await ctx.close();
        if (measure) {
          assert.ok(video);
          await video.saveAs(path.join(out, id + '.webm'));
          assert.ok((await stat(path.join(out, id + '.webm'))).size);
        }
      }
    }
    if (r.errors.length && r.status === 'PASS') r.status = 'FAIL';
    console.log(id, r.status, r.errors, r.metrics, r.workload);
  }
} finally {
  await browser?.close();
  if (http?.listening) await new Promise(res => http.close(res));
  await server?.close(); await rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  await writeFile(path.join(out, 'metrics.json'), JSON.stringify(report, null, 2) + '\n');
}
if (Object.keys(report.scenes).length !== 3 || Object.values(report.scenes).some(r => r.status !== 'PASS' || r.errors.length)) process.exitCode = 1;
