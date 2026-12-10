/* global document */
import assert from 'node:assert/strict';

export const workloads = {
  canvas: {
    setup: p => p.locator('[data-card="119"]').waitFor(),
    async inspect(p) {
      const nodes = await p.locator('[data-card]').count(), edges = await p.locator('[data-edge]').count();
      assert.equal(nodes, 224); assert.equal(edges, 210);
      const placement = await p.locator('[data-card="119"]').evaluate(el => [parseFloat(el.style.left), parseFloat(el.style.top)]);
      assert.ok(placement.every(n => Number.isFinite(n) && n % 24 === 0), 'drag must finish on the world grid');
      return { nodes, edges, placement };
    },
    async drive(p) {
      const world = p.getByTestId('dag-world');
      const before = await world.getAttribute('style');
      const view = await p.getByTestId('dag-viewport').boundingBox();
      const x = view.x + 8, y = view.y + 8;
      await p.mouse.move(x, y); await p.mouse.down();
      await p.mouse.move(x + 50, y + 32, { steps: 24 }); await p.mouse.up();
      assert.notEqual(await world.getAttribute('style'), before);
      const node = p.locator('[data-dag-node="119"]');
      const center = async () => { const b = await node.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
      await p.mouse.move(...await center()); await p.mouse.wheel(0, -430);
      await p.waitForFunction(() => Number.parseInt(document.querySelector('[title="重置到 100%"]')?.textContent) >= 45);
      const edge = p.locator('[data-edge="edge-119"]');
      const path = await edge.getAttribute('d'), [cx, cy] = await center();
      await p.mouse.move(cx, cy); await p.mouse.down();
      await p.mouse.move(cx + 138, cy - 47, { steps: 48 }); await p.mouse.up();
      assert.notEqual(await edge.getAttribute('d'), path);
    },
  },
  diff: {
    setup: p => p.getByTitle('ledger.txt', { exact: true }).waitFor(),
    async inspect(p) {
      const bytes = await p.evaluate(() => Number(document.body.dataset.patchBytes));
      const rows = Number(await p.locator('[role="table"]').getAttribute('aria-rowcount'));
      const mountedRows = await p.locator('[data-diff-kind]').count();
      assert.ok(bytes >= 20 * 1024 * 1024); assert.equal(rows, 20482);
      assert.ok(mountedRows > 0 && mountedRows < 80);
      return { bytes, rows, mountedRowsAtEnd: mountedRows };
    },
    async drive(p) {
      await p.getByTitle('ledger.txt', { exact: true }).click();
      const first = p.locator('[data-diff-kind="add"]').first();
      await first.waitFor();
      const scroll = first.locator('xpath=ancestor::*[contains(@class,"overflow-auto")][1]');
      const box = await scroll.boundingBox();
      await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      for (let i = 0; i < 32; i++) await p.mouse.wheel(0, 660);
      assert.ok(await scroll.evaluate(el => el.scrollTop > 0));
      await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await p.getByText('END-OF-LEDGER', { exact: true }).waitFor();
      const tail = await p.getByText('END-OF-LEDGER', { exact: true }).boundingBox();
      assert.ok(tail.y < box.y + box.height && tail.y > box.y);
    },
  },
  terminal: {
    setup: p => p.locator('[data-xterm-host="build"] textarea').waitFor({ state: 'attached' }),
    async inspect(p) {
      const data = await p.evaluate(() => ({
        bytes: Number(document.body.dataset.parsed), elapsedMs: Number(document.body.dataset.replayMs),
        renderer: document.body.dataset.replayRenderer, activeInput: document.body.dataset.typed,
      }));
      assert.ok(data.bytes > 2 * 1024 * 1024 && data.elapsedMs > 0);
      assert.ok(data.renderer === 'dom' || data.renderer === 'webgl');
      assert.equal(data.activeInput, 'shell');
      return data;
    },
    async drive(p) {
      const viewport = p.locator('[data-terminal-viewport="build"]');
      await viewport.click(); await p.keyboard.press('g');
      await p.waitForFunction(() => Number(document.body.dataset.parsed) > 2 * 1024 * 1024);
      await p.locator('[data-terminal-tab="shell"] button').first().click();
      await p.locator('[data-xterm-host="shell"] textarea').waitFor({ state: 'attached' });
      await p.keyboard.press('x');
      await p.waitForFunction(() => document.body.dataset.typed === 'shell');
    },
  },
};
