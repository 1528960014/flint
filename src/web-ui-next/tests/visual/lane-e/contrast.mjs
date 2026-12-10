/* global document, window */
// Run separately: masking glyphs and reading pixels never enter an input window.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import Color from 'colorjs.io';
import { out, withShell } from './harness.mjs';
import { tasks } from './scenes.mjs';
import { focusPoints, grounds, inkMask, materialPairs, textRuns } from './ink-probe.mjs';

const observed = new Map();
const rgb = css => {
  if (!observed.has(css)) observed.set(css, new Color(css).to('srgb'));
  return observed.get(css);
};
function over(ink, ground, opacity=1) {
  const a = ink.alpha * opacity;
  return a === 1 ? ink : new Color('srgb', ink.coords.map((v,i) => a*v + (1-a)*ground.coords[i]));
}
function bucket() { return { checks:0, worst:null, failures:[] }; }
function record(b, label, ink, bg, limit, opacity=1, under='white') {
  const ground = over(rgb(bg),rgb(under));
  const ratio = over(rgb(ink),ground,opacity).contrastWCAG21(ground);
  assert.ok(Number.isFinite(ratio));
  const item = {label, ink, bg, under, opacity, ratio, limit};
  b.checks++;
  if (!b.worst || ratio < b.worst.ratio) b.worst = item;
  if (ratio < limit) b.failures.push(item);
}
const report = { scenes:[], materials:[], errors:[], startedAt:new Date().toISOString() };
const scope = id => id === 'settings' ? '[role="dialog"]:has([data-active-settings-page])'
  : id === 'search' ? '[role="dialog"]:has([data-slot="command-list"])' : '[data-scene="'+id+'"]';
const modes = ['light','dark'];
const frames = () => new Promise(done => window.requestAnimationFrame(() => window.requestAnimationFrame(done)));
// Each page boots directly in its nominated skin. Mixing ink from frame N
// with backdrop pixels from N+1 during a live preview is not a contrast ratio.
async function settled(page) {
  await page.evaluate(frames);
  await page.evaluate(async () => {
    await Promise.all(document.getAnimations().filter(a => a.playState === 'running' &&
      Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a => a.finished.catch(() => {})));
  });
  await page.evaluate(frames);
}
const focusTarget = {
  home: '[data-range="7"]', assistants: '[data-assistant-id="desk-1"] [title="配置助理"]',
  memory: '[data-entry-id="memo-2"] [aria-label="编辑"]', settings: '[role="tab"][aria-selected="true"]',
  sparks: 'input[placeholder*="Spark"]', search: '[data-slot="command-input"]',
};
async function focusContrast(page, scene) {
  const target = page.locator(scope(scene)).locator(focusTarget[scene]);
  // Set keyboard modality, then focus a predetermined control, not the first
  // one with a passing ring. This is a paint check, not a tab-order test.
  await page.mouse.move(1,1);
  await page.keyboard.press('Tab');
  await target.focus();
  await target.scrollIntoViewIfNeeded();
  await settled(page);
  const points = await target.evaluate(focusPoints);
  const runs = points.map(point => ({points:[point]}));
  const capture = async () => (await page.screenshot()).toString('base64');
  const withRing = await capture();
  const mask = await page.addStyleTag({content:':focus-visible {outline-color:transparent !important;}'});
  let withoutRing;
  try {
    await settled(page);
    assert.equal(await target.evaluate(el => getComputedStyle(el).outlineColor),'rgba(0, 0, 0, 0)');
    assert.deepEqual(await target.evaluate(focusPoints),points,'Control moved between the two paints');
    withoutRing = await capture();
  } finally { await mask.evaluate(el => el.remove()); }
  const on = await page.evaluate(grounds,{png:withRing,runs});
  const off = await page.evaluate(grounds,{png:withoutRing,runs});
  const boundary = bucket();
  for (let i = 0; i < on.length; i++) {
    const ink = on[i].grounds[0], bg = off[i].grounds[0];
    record(boundary, 'focus ' + focusTarget[scene] + ' @ ' + points[i], ink, bg, 3);
  }
  assert.ok(boundary.checks, 'No focus samples in viewport');
  return boundary;
}

try {
  await withShell(async ({fixture,origin,browser}) => {
    report.chromium = browser.version();
    const discovery = await fixture('light',false);
    let skins;
    try {
      const page = await discovery.newPage();
      await page.goto(origin);
      await page.waitForLoadState('networkidle');
      skins = await page.evaluate(async () => Object.entries((await import('/src/tokens/index.ts')).BUILTIN_SKINS)
        .map(([id,s]) => [id,s.name]));
      assert.ok(skins.length);
    } finally { await discovery.close(); }
    for (const [skin,name] of skins) for (const mode of modes) {
      const ctx = await fixture(mode,false,undefined,skin);
      try {
        for (const task of tasks) {
          const page = await ctx.newPage();
          page.setDefaultTimeout(9000);
          try {
            await page.emulateMedia({reducedMotion:'reduce'});
            await page.goto(origin);
            await page.locator('.home-footer').waitFor();
            await task.setup?.(page); await task.ready(page); await task.drive(page);
            await page.waitForLoadState('networkidle');
            await page.evaluate(() => document.fonts.ready.then(() => true));
            await settled(page);
            assert.equal(await page.locator('html').getAttribute('data-color-scheme'),mode);
            assert.equal(await page.locator('html').getAttribute('data-flint-skin'),name);
            const hasSpaces = await page.evaluate(() => !!getComputedStyle(document.documentElement).getPropertyValue('--flint-space-wash').trim());
            if (!process.env.FLINT_LANE_E_ROOT) assert.ok(hasSpaces,'Space contract not loaded');
            if (task.id === 'home' && hasSpaces) {
              const text = bucket(), boundary = bucket();
              for (const r of await page.evaluate(materialPairs)) record(r.limit === 3 ? boundary : text,
                r.label,r.ink,r.bg,r.limit,1,r.under);
              report.materials.push({skin,mode,text,boundary});
            }
            const ink = await page.evaluate(textRuns,scope(task.id));
            const mask = await page.addStyleTag({content:inkMask});
            let png;
            try { png = (await page.screenshot()).toString('base64'); }
            finally { await mask.evaluate(el => el.remove()); }
            const text = bucket();
            for (const r of await page.evaluate(grounds,{png,runs:ink})) {
              for (const bg of r.grounds) record(text,r.slot+' · '+r.label,r.ink,bg,4.5,r.opacity);
            }
            const result = {scene:task.id,skin,mode,runs:ink.length,text,boundary:null};
            report.scenes.push(result);
            result.boundary = await focusContrast(page,task.id);
            assert.deepEqual(await page.evaluate(() => [...new Set(globalThis.__polishUnhandled)]),[]);
          } catch(e) { report.errors.push([task.id,skin,mode].join('/')+': '+String(e.message)); }
          finally { await page.close(); }
        }
        console.log(skin, mode);
      } finally { await ctx.close(); }
    }
    assert.equal(report.scenes.length,tasks.length * skins.length * modes.length);
  });
} catch(e) { report.errors.push(String(e.message)); }
const buckets = [...report.scenes.flatMap(s=>s.boundary ? [s.text,s.boundary] : [s.text]),...report.materials.flatMap(r=>[r.text,r.boundary])];
report.checks = buckets.reduce((n,b)=>n+b.checks,0);
report.failedChecks = buckets.reduce((n,b)=>n+b.failures.length,0);
report.status = buckets.length && !report.errors.length && !report.failedChecks ? 'PASS' : 'FAIL';
report.finishedAt = new Date().toISOString();
await mkdir(out,{recursive:true});
await writeFile(path.join(out,'contrast.json'),JSON.stringify(report,null,2)+'\n');
console.log(report.status, report.checks, 'checks;', report.failedChecks, 'failed', report.errors);
if (report.status !== 'PASS') process.exitCode = 1;
