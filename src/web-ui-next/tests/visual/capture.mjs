/* global document, window */
import console from 'node:console';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { createServer, version as viteVersion } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { shellScenes, desktop } from './scenes.mjs';
import { installSampler } from './sampler.mjs';
import { summarize, LIMITS } from './metrics.mjs';
import { installMockHost } from './mock-host.mjs';
import { gallery } from './gallery.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
// A review run can keep its evidence outside the source tree. The checked-in
// baseline is only the default for intentional re-recording.
const baseline = process.env.FLINT_POLISH_OUTPUT_DIR
  ? path.resolve(process.env.FLINT_POLISH_OUTPUT_DIR)
  : path.join(root, 'docs/polish/baseline');
const options = process.argv.slice(2);
const laneC = options.length === 1 && options[0] === '--lane-c';
if (!laneC && options.some(o => o !== '--shell-only')) throw Error('Usage: node tests/visual/capture.mjs [--shell-only | --lane-c]');
const shellOnly = options.includes('--shell-only');
// A debugging subset must not replace the full gate.
const out = laneC && !process.env.FLINT_POLISH_OUTPUT_DIR ? path.join(root, 'docs/polish/lane-C/after') : shellOnly ? path.join(baseline, 'shell-only') : baseline;
const report = {
  schemaVersion: 1, startedAt: new Date().toISOString(), scope: laneC ? 'lane-C · live transcript' : shellOnly ? 'shell-only' : 'shell + recipe',
  environment: { platform: process.platform, arch: process.arch, node: process.version,
    playwright: createRequire(import.meta.url)('playwright/package.json').version, vite: viteVersion,
    colorScheme: 'light', reducedMotion: 'no-preference', warmup: 'separate non-persistent context per scene',
    renderer: 'Vite dev · headless Chromium · Playwright video', locale: 'zh-CN', timezone: 'UTC', dpr: 1 },
  limits: LIMITS, status: 'ERROR', errors: [], scenes: [],
};

function message(error) {
  return stripVTControlCharacters(String(error?.message ?? error)).replaceAll(root, '<renderer>/')
    .replaceAll(os.homedir(), "<home>").slice(0, 1400);
}

function deadline(promise, ms, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error(label + ' timed out')), ms);
  })]).finally(() => clearTimeout(timer));
}

async function getScenes() {
  if (laneC) return [(await import('./lane-c.mjs')).laneCScene];
  const scenes = shellScenes.map(s => ({ ...s, group: 'shell' }));
  if (!shellOnly) {
    try {
      const { recipeScenes } = await import('./recipe-scenes.mjs');
      if (!Array.isArray(recipeScenes) || !recipeScenes.length) throw Error('recipeScenes 为空或不是数组');
      scenes.push(...recipeScenes.map(s => ({ ...s, group: 'recipe' })));
    } catch (e) {
      report.errors.push('配方夹具未就绪：' + message(e));
    }
  }
  const ids = new Set();
  for (const s of scenes) {
    if (typeof s.id !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(s.id) || ids.has(s.id.toLowerCase())
      || !s.title || !s.steps || typeof s.drive !== 'function' || typeof s.setup !== 'function'
      || (s.url && !/^\/(?!\/)/.test(s.url))) throw Error('无效或重复的场景：' + s.id);
    ids.add(s.id.toLowerCase());
  }
  return scenes;
}

async function openFixture(browser, origin, s, recordVideo, diagnostics) {
  const ctx = await browser.newContext({
    viewport: s.viewport ?? desktop, deviceScaleFactor: 1, locale: 'zh-CN', timezoneId: 'UTC',
    colorScheme: 'light', reducedMotion: 'no-preference', serviceWorkers: 'block',
    acceptDownloads: false, ...(recordVideo ? { recordVideo } : {}),
  });
  try {
    await ctx.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === origin && url.protocol === 'http:') return route.continue();
      diagnostics.blockedRequests.push(url.protocol + '//' + url.host);
      return route.abort('blockedbyclient');
    });
    // Never connectToServer(), even for a loopback socket. A desktop transport is NOT a Vite proxy.
    await ctx.routeWebSocket('**/*', socket => {
      const url = new URL(socket.url());
      diagnostics.blockedSockets.push(url.origin);
      // Leave this Playwright-side sink unpaired. Closing it during the Vite
      // client's initial handshake causes a pageerror and starts its reconnect logic.
      // With no upstream peer, neither incoming nor outgoing messages reach a server.
    });
    if (laneC) {
      const { installLaneCStream } = await import('./lane-c.mjs');
      await ctx.addInitScript({ content: '(' + installMockHost + ')("transcript");(' + installLaneCStream + ')(' + JSON.stringify(s.id) + ');' });
    } else await ctx.addInitScript(installMockHost, s.dataset ?? 'empty');
    await ctx.addInitScript(installSampler);
    return ctx;
  } catch (e) {
    await ctx.close();
    throw e;
  }
}

function logs() {
  return { pageErrors: [], httpErrors: [], consoleErrors: [], unhandledRpc: [], blockedRequests: [], blockedSockets: [] };
}

async function ready(page, origin, s, diagnostics) {
  page.setDefaultTimeout(7000);
  page.on('pageerror', e => diagnostics.pageErrors.push(message(e)));
  page.on('response', r => {
    if (r.status() >= 400 && new URL(r.url()).origin === origin)
      diagnostics.httpErrors.push(r.status() + ' ' + new URL(r.url()).pathname);
  });
  page.on('console', msg => {
    if (msg.type() === 'error' && diagnostics.consoleErrors.length < 10)
      diagnostics.consoleErrors.push(message(msg.text()));
  });
  const url = new URL(s.url ?? '/', origin);
  if (url.origin !== origin) throw Error('Non-local scene');
  await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await deadline(s.setup(page), 30000, 'Scene setup');
  await page.waitForLoadState('networkidle', { timeout: 20000 });
  await deadline(page.evaluate(() => document.fonts.ready.then(() => true)), 10000, 'Fonts');
}

async function checkFile(file) {
  if (!(await stat(file)).size) throw Error('空制品：' + path.basename(file));
}

async function capture(browser, origin, temp, s) {
  const r = {
    id: s.id, group: s.group, title: s.title, steps: s.steps, url: s.url ?? '/',
    viewport: s.viewport ?? desktop, dataset: s.dataset ?? 'empty', status: 'ERROR',
    errors: [], diagnostics: logs(), screenshot: null, video: null, raw: null, metrics: null,
  };
  report.scenes.push(r);
  let ctx, page, video, phase = 'prepare';
  try {
    // Compile this path once outside the evidence context. Never reroll measured numbers.
    const warm = await openFixture(browser, origin, s, null, logs());
    try {
      const p = await warm.newPage();
      await ready(p, origin, s, logs());
      await deadline(s.drive(p), 30000, 'Warmup driver');
    } catch (e) {
      r.errors.push('warmup: ' + message(e)); // A cold/incomplete path is not a warm-path product result.
    } finally { await warm.close(); }

    phase = 'setup';
    ctx = await openFixture(browser, origin, s, { dir: temp, size: r.viewport }, r.diagnostics);
    page = await ctx.newPage();
    video = page.video();
    await ready(page, origin, s, r.diagnostics);
    phase = 'drive';
    await page.evaluate(() => window.__polish.arm());
    const observations = await deadline(s.drive(page), 30000, 'Scene driver');
    phase = 'measure';
    r.raw = await deadline(page.evaluate(() => window.__polish.finish()), 12000, 'Interaction settle');
    r.metrics = summarize(r.raw);
    if (s.check) { r.observations = observations; s.check(observations); }
  } catch (e) {
    r.errors.push(phase + ': ' + message(e));
  } finally {
    // On setup/interaction failures retain the actual surface, NOT a fabricated screenshot or a partial metric.
    if (page && !page.isClosed()) {
      try {
        r.diagnostics.unhandledRpc = await page.evaluate(() => [...new Set(globalThis.__polishUnhandled)]);
        if (r.diagnostics.unhandledRpc.length) r.errors.push('Mock 缺少 RPC：' + r.diagnostics.unhandledRpc.join(', '));
      } catch (e) { r.errors.push('mock: ' + message(e)); }
      try {
        const file = 'media/' + s.id + '.png';
        await page.screenshot({ path: path.join(out, file), timeout: 10000 });
        await checkFile(path.join(out, file)); r.screenshot = file;
      } catch (e) { r.errors.push('screenshot: ' + message(e)); }
    }
    try { await ctx?.close(); } catch (e) { r.errors.push('context: ' + message(e)); }
    if (!video) r.errors.push('video: 无录屏');
    else try {
      const file = 'media/' + s.id + '.webm';
      await video.saveAs(path.join(out, file));
      await checkFile(path.join(out, file)); r.video = file;
    } catch (e) { r.errors.push('video: ' + message(e)); }
  }
  if (r.diagnostics.pageErrors.length) r.errors.push(...r.diagnostics.pageErrors);
  if (r.diagnostics.httpErrors.length) r.errors.push(...r.diagnostics.httpErrors);
  if (r.errors.length || !r.metrics) r.status = 'ERROR';
  else if (r.raw.dropped || !r.raw.inputs.length || r.raw.start === null || !(r.raw.end > r.raw.start) || !r.metrics.frames || r.metrics.cls === null
    || !r.metrics.longTasks || r.metrics.inpMs === null) r.status = 'MISSING';
  else r.status = r.metrics.failures.length ? 'FAIL' : 'PASS';
  console.log(`[${r.status}] ${s.id}: ${[...r.errors, ...(r.metrics?.failures ?? [])].join('; ') || 'OK'}`);
}

async function main() {
  let temp, server, http, browser;
  await mkdir(path.join(out, 'media'), { recursive: true });
  try {
    const scenes = await getScenes();
    temp = await mkdtemp(path.join(os.tmpdir(), 'flint-polish-'));
    server = await createServer({
      root, configFile: false, envDir: false, cacheDir: path.join(temp, 'vite'), clearScreen: false,
      plugins: [react(), tailwindcss()], resolve: { alias: { '@': path.join(root, 'src') }, dedupe: ['react', 'react-dom'] },
      // A broken optional recipe import must not disable shell pre-bundling.
      // Recipe-only dependencies are discovered in the isolated path warmup.
      optimizeDeps: { entries: ['index.html'] },
      server: { host: '127.0.0.1', middlewareMode: true, open: false, hmr: false, ws: false, watch: null,
        fs: { allow: [root, path.resolve(root, '../../node_modules'), path.join(temp, 'vite')] } },
    });
    // Vite 7 treats server.port=0 as its default port. Let the OS bind the real
    // listener directly: no check-then-bind race, shared dev port or extra HMR port.
    http = createHttpServer(server.middlewares);
    await new Promise((resolve, reject) => http.once('error', reject).listen(0, '127.0.0.1', resolve));
    const address = http.address();
    if (address.address !== '127.0.0.1') throw Error('非 loopback 服务器');
    const origin = 'http://127.0.0.1:' + address.port;
    browser = await chromium.launch({ headless: true });
    report.environment.chromium = browser.version();
    for (const s of scenes) await capture(browser, origin, temp, s);
    if (laneC) {
      const { probeChat } = await import('./lane-c-probes.mjs');
      const probe = { id: 'c-probes', dataset: 'transcript', setup: p => p.locator('[data-scene=home]').waitFor() };
      const diagnostics = logs();
      const ctx = await openFixture(browser, origin, probe, null, diagnostics);
      try {
        const p = await ctx.newPage(); await ready(p, origin, probe, diagnostics);
        const result = await probeChat(p);
        diagnostics.unhandledRpc = await p.evaluate(() => [...new Set(globalThis.__polishUnhandled)]);
        await writeFile(path.join(out, 'probes.json'), JSON.stringify({ result, diagnostics }, null, 2));
        if (diagnostics.pageErrors.length || diagnostics.httpErrors.length || diagnostics.unhandledRpc.length)
          throw Error('Lane C probe diagnostics: ' + JSON.stringify(diagnostics));
      } finally { await ctx.close(); }
    }
  } catch (e) {
    report.errors.push(message(e));
  } finally {
    for (const close of [() => browser?.close(),
      () => http?.listening && new Promise((resolve, reject) => http.close(e => e ? reject(e) : resolve())),
      () => server?.close(),
      () => temp && rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 })]) {
      try { await close(); } catch (e) { report.errors.push('cleanup: ' + message(e)); }
    }
    report.finishedAt = new Date().toISOString();
    const statuses = new Set(report.scenes.map(s => s.status));
    report.status = report.errors.length || !report.scenes.length || statuses.has('ERROR') ? 'ERROR'
      : statuses.has('MISSING') ? 'MISSING' : statuses.has('FAIL') ? 'FAIL' : 'PASS';
    await writeFile(path.join(out, 'metrics.json'), JSON.stringify(report, null, 2) + '\n');
    await writeFile(path.join(out, 'index.html'), gallery(report));
    console.log(report.status + ' · ' + path.join(out, 'index.html'));
    for (const error of report.errors) console.error(error);
    if (report.status !== 'PASS') process.exitCode = 1;
  }
}

await main();
