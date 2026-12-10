/* global document, getComputedStyle, DOMMatrixReadOnly */
// Semantic checks, separate from frame sampling. A reduced-motion user must
// reach exactly the same receipt, selection, draft panel and search result.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { out, withShell } from './harness.mjs';
import { tasks } from './scenes.mjs';

const report = { startedAt:new Date().toISOString(), scenes:[], errors:[] };
async function reduce(page, source) {
  if (source === 'system') await page.emulateMedia({reducedMotion:'reduce'});
  else await page.evaluate(async () => {
    const {useSettingsConfigStore} = await import('/src/domains/stores/settingsConfigStore.ts');
    await useSettingsConfigStore.getState().setReducedMotion('reduce',false);
  });
  await page.waitForFunction(() => parseFloat(getComputedStyle(document.documentElement)
    .getPropertyValue('--flint-spring-layout-duration')) === 0);
}
try {
  await withShell(async ({fixture,origin,browser}) => {
    report.chromium = browser.version();
    for (const source of ['system','app']) for (const task of tasks) {
      const ctx = await fixture('dark',false);
      const row = {source,scene:task.id,status:'FAIL'};
      report.scenes.push(row);
      try {
        const p = await ctx.newPage();
        p.setDefaultTimeout(8000);
        await p.goto(origin);
        await p.locator('.home-footer').waitFor();
        await task.setup?.(p);
        await task.ready(p);
        const card = p.locator('[data-assistant-id="desk-1"]');
        if (task.id === 'assistants') {
          // Interrupt the decoration; never move the actual hit/reading area.
          await card.scrollIntoViewIfNeeded();
          await card.hover();
        }
        await reduce(p,source);
        const kept = task.id === 'memory' ? '[data-entry-id="memo-2"]' :
          task.id === 'sparks' ? '[data-spark-card="tool-2"]' : null;
        const actor = kept ? await p.locator(kept).elementHandle() : null;
        await task.drive(p);
        if (actor) assert.ok(await actor.evaluate((el,selector) => el === document.querySelector(selector),kept));
        switch (task.id) {
          case 'assistants':
            assert.ok(await card.evaluate(el => {
              const pose = getComputedStyle(el,'::before').transform;
              return (pose === 'none' || new DOMMatrixReadOnly(pose).isIdentity) && el.dataset.selected !== undefined;
            }));
            break;
          case 'home': {
            const chart = p.locator('.home-heat-scroll');
            await chart.focus(); await chart.press('Home');
            assert.match(await chart.getAttribute('aria-label'), /\d{4}-\d\d-\d\d/);
            const ticker = p.locator('[data-metric="tokens"] [data-slot="number-ticker"]');
            assert.equal(await ticker.locator('[aria-hidden]').textContent(), await ticker.locator('.sr-only').textContent());
            break;
          }
          case 'memory':
            assert.equal(await p.locator('[data-entry-id="memo-2"] [aria-pressed]').getAttribute('aria-pressed'),'true');
            break;
          case 'settings':
            assert.equal(await p.locator('[role="tab"][aria-selected="true"]').count(),1);
            break;
          case 'search':
            assert.ok(await p.locator('[role="option"] mark').count() > 0);
            assert.equal(await p.locator('[data-slot="command-input"]:focus').inputValue(),'Flint');
            break;
        }
        assert.deepEqual(await p.evaluate(() => [...new Set(globalThis.__polishUnhandled)]),[]);
        row.status='PASS';
      } catch (e) { row.error = String(e.message); report.errors.push(source+'/'+task.id+': '+row.error); }
      finally { await ctx.close(); }
    }
  });
} catch(e) { report.errors.push(String(e.message)); }
report.status = !report.errors.length && report.scenes.length === 12 ? 'PASS' : 'FAIL';
report.finishedAt = new Date().toISOString();
await mkdir(out,{recursive:true});
await writeFile(path.join(out,'policy.json'),JSON.stringify(report,null,2)+'\n');
console.log(report.status,report.errors);
if (report.status !== 'PASS') process.exitCode=1;
