import assert from 'node:assert/strict';

const nav = id => async p => { await p.locator('[data-scene-nav="' + id + '"]').click(); };
const byId = (p, attr, id) => p.locator('[' + attr + '="' + id + '"]');
export const tasks = [
  { id: 'home', title: '概览 · 用量与热力图', steps: '选择7天，指向本周的有回执日期，核对日期与读数。',
    ready: p => p.locator('.home-footer').waitFor(), async drive(p) {
      await p.locator('[data-range="7"]').click();
      const date = await p.locator('[data-date]:not([fill=none])').last().getAttribute('data-date');
      assert.ok(date);
      await p.locator('[data-date="' + date + '"]').hover();
      assert.match(await p.locator('.home-chart-foot output').first().innerText(), new RegExp(date));
    } },
  { id: 'assistants', title: '助理 · 空间切换', steps: '选择第二位助理的人格文件，检查文件名和归属。',
    setup: nav('assistants'), ready: p => p.getByRole('textbox', {name:'IDENTITY.md'}).waitFor(),
    async drive(p) {
      const card = byId(p, 'data-assistant-id', 'desk-1');
      await card.getByRole('button', {name:'人格文件'}).click();
      await p.waitForFunction(() => document.querySelector('textarea[aria-label="IDENTITY.md"]')?.value.includes('校对'));
      await card.hover();
    } },
  { id: 'memory', title: '记忆 · 置顶重排', steps: '置顶第三条，检查同一ID移动到首行、未产生重复。',
    setup: nav('memory'), ready: p => byId(p,'data-entry-id','memo-2').waitFor(), async drive(p) {
      await byId(p,'data-entry-id','memo-2').getByRole('button', { name:'置顶', exact:true }).click();
      await p.waitForFunction(() => document.querySelector('[data-entry-id]')?.dataset.entryId === 'memo-2');
      assert.equal(await p.locator('[data-entry-id]').count(), 3);
    } },
  { id: 'settings', title: '设置 · 分组导航', steps: '外观→快捷键→外观，确认活动标签与内容一致。',
    setup: p => p.getByRole('button', { name:'打开设置' }).click(), ready: p => p.getByRole('tab', { name:'快捷键' }).waitFor(),
    async drive(p) {
      await p.getByRole('tab', { name:'快捷键' }).click();
      await p.getByRole('tab', { name:'外观与皮肤' }).click();
      assert.equal(await p.getByRole('tab', {name:'外观与皮肤'}).getAttribute('aria-selected'),'true');
      await p.locator('[data-active-settings-page="appearance"]').waitFor();
    } },
  { id: 'sparks', title: 'Spark · 筛选网格', steps: '筛选已置顶，核对保留下来的两个应用。',
    setup: nav('sparks'), ready: p => byId(p,'data-spark-card','tool-2').waitFor(), async drive(p) {
      await p.getByRole('button', {name:'已置顶', exact:true}).click();
      await byId(p,'data-spark-card','tool-1').waitFor({state:'hidden'});
      assert.equal(await p.locator('[data-spark-card]').count(), 2);
    } },
  { id: 'search', title: '检索 · 高亮与键盘', steps: 'Ctrl+K→输入Flint→↓↑↓，核对活动结果与输入焦点。',
    ready: p => p.locator('.home-footer').waitFor(), async drive(p) {
      await p.keyboard.press('Control+k');
      const input = p.locator('[data-slot="command-input"]:focus');
      await input.pressSequentially('Flint');
      await p.keyboard.press('ArrowDown');
      const down = await input.getAttribute('aria-activedescendant');
      await p.keyboard.press('ArrowUp');
      assert.notEqual(await input.getAttribute('aria-activedescendant'), down);
      await p.keyboard.press('ArrowDown');
      assert.equal(await input.getAttribute('aria-activedescendant'), down);
      assert.equal(await input.evaluate(el => !!document.getElementById(el.getAttribute('aria-activedescendant'))), true);
    } },
];
