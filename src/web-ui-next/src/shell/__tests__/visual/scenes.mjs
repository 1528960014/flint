import assert from 'node:assert/strict';
import { overlayScenes } from '../../../ui/primitives/__tests__/visual/overlays-scenes.mjs';

const home = p => p.locator('[data-scene="home"] .home-footer').waitFor();
const slot = (p, name) => p.locator('[data-slot="' + name + '"]');
const focus = (p, name) => p.locator('[data-slot="' + name + '"]:focus').waitFor();

export const interactionScenes = [
  {
    id: 'arc-peek', title: '真实壳层 · 临时导航改向', setup: home,
    steps: '折叠，等固定布局落位；从边缘探入、移出并折返，再用键盘收放。核对正文 X、同一栏面和还焦。',
    async drive(p) {
      const toggle = p.locator('[aria-controls="flint-sidebar"]'), face = slot(p, 'desktop-rail-face');
      const width = (await face.boundingBox()).width;
      await toggle.click(); await face.waitFor({ state: 'hidden' });
      await p.waitForFunction(() => getComputedStyle(document.querySelector('[data-slot="scene-stage"]')
        .closest('[data-slot="shared-element"]')).transform === 'none');
      const x = async () => (await slot(p, 'scene-stage').boundingBox()).x;
      const positions = [await x()];
      const enter = () => slot(p, 'sidebar-peek-edge').hover({ position: { x: 2, y: 20 } });
      await enter(); await p.locator('[data-mode="peek"]').waitFor(); positions.push(await x());
      const actor = await face.elementHandle();
      await p.mouse.move(width / 2, 105); assert.equal(await face.getAttribute('data-mode'), 'peek');
      await p.mouse.move(width + 80, 105); await p.locator('[data-mode="hidden"][inert]').waitFor({ state: 'attached' });
      await enter(); await p.locator('[data-mode="peek"]').waitFor(); positions.push(await x());
      assert.ok(await actor.evaluate(node => node === document.querySelector('[data-slot="desktop-rail-face"]')));
      await p.getByRole('searchbox', { name: '筛选会话' }).focus();
      await p.keyboard.press('Escape'); await focus(p, 'sidebar-peek-trigger');
      await p.keyboard.press('Enter'); await p.locator('[data-mode="peek"]').waitFor();
      await p.mouse.move(width + 80, 160); positions.push(await x());
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      const delta = Math.max(...positions) - Math.min(...positions);
      assert.ok(delta <= 1, 'peek moved the primary reading edge: ' + delta);
      await toggle.click(); await p.locator('[data-mode="fixed"]').waitFor();
      assert.ok(Math.abs((await face.boundingBox()).width - width) <= 1);
      return { primaryDeltaPx: delta, restoredWidth: width, sameActor: true };
    }, check: obs => assert.ok(obs.sameActor && obs.primaryDeltaPx <= 1),
  }, {
    id: 'arc-command', title: '真实壳层 · 命令栏改向与临时入口还焦',
    async setup(p) {
      await home(p); await p.locator('[aria-controls="flint-sidebar"]').click();
      await slot(p, 'sidebar-peek-trigger').focus(); await p.keyboard.press('Enter');
      await p.getByRole('button', { name: '搜索 (Ctrl+K)', exact: true }).focus();
    },
    steps: '从临时栏 Ctrl+K；Esc 后立即 Ctrl+K。核对同一输入与活动项对齐；临时栏已收回，最终回到标题栏搜索。',
    async drive(p) {
      await p.keyboard.press('Control+k'); await focus(p, 'command-input');
      const input = await slot(p, 'command-input').elementHandle();
      await p.keyboard.press('Escape'); await p.keyboard.press('Control+k'); await focus(p, 'command-input');
      assert.ok(await input.evaluate(node => node === document.activeElement), 'input remounted during reversal');
      await p.keyboard.type('settings');
      for (const key of ['ArrowDown', 'ArrowDown', 'ArrowUp']) await p.keyboard.press(key);
      await p.waitForFunction(() => {
        const id = document.activeElement?.getAttribute('aria-activedescendant');
        return id && document.getElementById(id)?.querySelector('[data-slot="command-highlight"]');
      });
      assert.equal(await slot(p, 'command-highlight').count(), 1);
      await p.waitForFunction(() => {
        const row = document.getElementById(document.activeElement.getAttribute('aria-activedescendant'));
        const r = row?.getBoundingClientRect(), pill = row?.querySelector('[data-slot="command-highlight"]')?.getBoundingClientRect();
        return r && pill && Math.abs(r.left - pill.left) <= 1 && Math.abs(r.top - pill.top) <= 1;
      });
      await p.keyboard.press('Escape'); await p.locator('[aria-label="打开全局搜索"]:focus').waitFor();
      return { sameInput: true, highlights: 1, focusReturned: true };
    }, check: obs => assert.ok(obs.focusReturned),
  }, {
    id: 'arc-catalog', title: '真实侧栏 · 跨组置顶与菜单持焦时删除',
    async setup(p) {
      await home(p);
      await p.evaluate(async () => {
        const { useSessionCatalogStore: store } = await import('/src/domains/stores/sessionCatalogStore.ts');
        const { useWorkspaceStore: ws } = await import('/src/domains/stores/workspaceStore.ts');
        const w = ws.getState().workspacesById[ws.getState().activeWorkspaceId];
        for (const [i, id] of ['rail-a', 'rail-b', 'rail-c'].entries()) store.getState().upsertSession({
          sessionId: id, title: id, updatedAt: i, createdAt: i, workspaceId: w?.id, workspacePath: w?.rootPath,
        });
      });
    },
    steps: '置顶中间一项，确认仍是原节点；重新用键盘打开该项菜单，模拟目录刷新移除它，焦点必须回到存活邻项。',
    async drive(p) {
      const rows = p.locator('[data-slot="sidebar-session"]'), row = p.locator('[data-session-id="rail-b"]');
      const original = await row.elementHandle(), trigger = slot(row, 'menu-trigger');
      await trigger.click(); await p.getByRole('menuitem', { name: '置顶会话' }).click();
      await p.waitForFunction(() => document.querySelector('[data-slot="sidebar-session"]')?.dataset.sessionId === 'rail-b');
      assert.ok(await original.evaluate(n => n.isConnected && n === document.querySelector('[data-session-id="rail-b"]')));
      await p.getByRole('menu').waitFor({ state: 'hidden' });
      await trigger.press('ArrowDown'); await p.locator('[role="menuitem"]:focus').waitFor();
      // An incoming catalog change, *not* a synthetic click or live daemon deletion.
      await p.evaluate(async () => {
        const { useSessionCatalogStore: store } = await import('/src/domains/stores/sessionCatalogStore.ts');
        store.setState(s => {
          const sessionsById = { ...s.sessionsById }; delete sessionsById['rail-b'];
          return { sessionsById, pinnedIds: s.pinnedIds.filter(id => id !== 'rail-b') };
        });
      });
      await row.waitFor({ state: 'detached' }); await p.locator('[data-session-id="rail-c"] > button:focus').waitFor();
      assert.deepEqual(await rows.evaluateAll(ns => ns.map(n => n.dataset.sessionId)), ['rail-c', 'rail-a']);
      return { keptNodeOnPin: true, remaining: 2, focusedNeighbor: 'rail-c' };
    }, check: obs => assert.equal(obs.focusedNeighbor, 'rail-c'),
  }, ...overlayScenes,
];
