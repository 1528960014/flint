/* global document, window */
// Six real shell destinations; the same sampler, thresholds, memory host, viewport,
// video and per-task warmup contract as tests/visual/capture.mjs. No shared output.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { version } from 'vite';
import { builtDir, out, withShell } from './harness.mjs';
import { LIMITS, summarize } from '../metrics.mjs';
import { desktop as viewport } from '../scenes.mjs';
import { gallery } from '../gallery.mjs';
import { tasks } from './scenes.mjs';

const report = { startedAt: new Date().toISOString(), scope:'车道E · 六个真实场景 × 双主题 · ' + (builtDir ? '构建版补测' : '开发门禁'), limits: LIMITS,
  environment: { delivery:builtDir ? 'vite-preview' : 'vite-dev', playwright:createRequire(import.meta.url)('playwright/package.json').version, platform:process.platform, arch:process.arch, vite:version, node:process.version, dpr:1,
    locale:'zh-CN', timezone:'UTC', reducedMotion:'no-preference', viewport, video:true }, scenes:[], errors:[] };

try {
  await mkdir(path.join(out, 'media'), {recursive:true});
  await withShell(async ({fixture, browser, origin}) => {
  report.environment.chromium = browser.version();
  for (const mode of ['light','dark']) for (const task of tasks) {
    const id = task.id + '-' + mode;
    const diagnostics = { blockedRequests:[], blockedSockets:[], consoleErrors:[], unhandledRpc:[] };
    const r = { id, title:task.title + ' · ' + mode, steps:task.steps, viewport, group:'shell',
      dataset:'space-workbench-v1', url:'/', mode, diagnostics, errors:[], metrics:null, raw:null, status:'ERROR' };
    report.scenes.push(r);
    for (const measured of [false,true]) {
      const ctx = await fixture(mode, measured, diagnostics);
      let page;
      try {
        page = await ctx.newPage();
        page.setDefaultTimeout(8000);
        page.on('pageerror', e => r.errors.push(e.message));
        page.on('console', m => { if(m.type()==='error') diagnostics.consoleErrors.push(m.text().slice(0,300)); });
        page.on('response', res => {if(res.status() >= 400) r.errors.push(res.status() + ' ' + new URL(res.url()).pathname);});
        await page.goto(origin);
        await page.locator('.home-footer').waitFor();
        await page.waitForLoadState('networkidle');
        await page.evaluate(() => document.fonts.ready.then(() => true));
        if (measured) await page.evaluate(() => window.__polish.arm());
        await task.setup?.(page);
        await task.ready(page);
        await task.drive(page);
        if (measured) {
          r.raw = await page.evaluate(() => window.__polish.finish());
          r.metrics = summarize(r.raw);
        }
        assert.equal(await page.locator('html').getAttribute('data-color-scheme'),mode);
        const rpc = await page.evaluate(() => [...new Set(globalThis.__polishUnhandled)]);
        diagnostics.unhandledRpc.push(...rpc);
        assert.deepEqual(rpc,[]);
      } catch(e) { r.errors.push((measured?'measure: ':'warmup: ') + String(e.message).slice(0,950)); }
      finally {
        try {
          if (page && measured) {
            r.screenshot = 'media/' + id + '.png';
            await page.screenshot({ path:path.join(out,r.screenshot) });
          }
        } finally { await ctx.close(); }
        if (page && measured) {
          r.video = 'media/' + id + '.webm'; await page.video().saveAs(path.join(out,r.video));
        }
      }
    }
    r.status = r.errors.length || !r.metrics ? 'ERROR'
      : r.metrics.inpMs === null || !r.metrics.frames || r.metrics.cls === null || !r.metrics.longTasks ? 'MISSING'
      : r.metrics.failures.length ? 'FAIL' : 'PASS';
    console.log(id, r.status, r.errors.join('; '), r.metrics?.failures);
  }
  });
} catch(e) { report.errors.push(String(e.message)); }
finally {
  report.status = report.scenes.length === tasks.length * 2 && !report.errors.length && report.scenes.every(s=>s.status==='PASS') ? 'PASS' : 'FAIL';
  report.finishedAt = new Date().toISOString();
  await writeFile(path.join(out,'metrics.json'),JSON.stringify(report,null,2)+'\n');
  await writeFile(path.join(out,'index.html'),gallery(report));
  console.log(report.status, report.errors);
  if (report.status !== 'PASS') process.exitCode = 1;
}
