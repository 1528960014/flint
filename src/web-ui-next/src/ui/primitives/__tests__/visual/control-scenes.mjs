import assert from 'node:assert/strict';
import process from 'node:process';

const before = process.env.LANE_B_BEFORE === '1';
const url = '/src/ui/primitives/__tests__/visual/controls.html' + (before ? '?before' : '');
export const desktop = { width: 960, height: 740 };
const setup = async p => { await p.getByTestId('save').waitFor(); };
export const shellScenes = [
  { id: 'b-edit-save', title: '笔记设置 · 编辑、写入、恢复', url, setup,
    steps: '改项目名 → Space 勾选/切换 → 单击保存 → 模拟响应；测忙碌期间按钮宽和占位后锚点。',
    async drive(p) {
      const name = p.getByRole('textbox', { name: '项目名' });
      await name.click(); await name.press('End'); await name.pressSequentially('-arc');
      const check = p.getByRole('checkbox'), toggle = p.getByRole('switch');
      await check.focus(); await check.press('Space');
      await toggle.focus(); await toggle.press('Space');
      assert.equal(await check.getAttribute('aria-checked'), 'true'); assert.equal(await toggle.getAttribute('aria-checked'), 'true');
      const save = p.getByTestId('save'), out = p.getByTestId('out');
      const anchor = await out.boundingBox(), box = await save.boundingBox();
      await save.click();
      assert.ok(await save.isDisabled()); assert.equal(await out.textContent(), '正在保存');
      assert.equal((await save.boundingBox()).width, box.width);
      assert.equal((await out.boundingBox()).y, anchor.y);
      if (!before) assert.equal(await save.locator('[data-slot=busy-mark]').count(), 1);
      await p.getByTestId('resolve').click();
      assert.equal(await out.getAttribute('data-writes'), '1');
      assert.equal((await out.boundingBox()).y, anchor.y);
      assert.equal(await name.inputValue(), '记录-arc');
    } },
  { id: 'b-range', title: '缓存上限 · 拖动与键盘提交', url, setup,
    steps: '从当前拇指拖过轨道 → 释放一次 → End → Home；区分装饰回弹与真实刻度。',
    async drive(p) {
      const range = p.getByRole('slider'), out = p.getByTestId('out');
      const box = await p.locator('[data-slot=slider-control]').boundingBox(), thumb = await p.locator('[data-slot=slider-thumb]').boundingBox();
      const y = thumb.y + thumb.height / 2;
      await p.mouse.move(thumb.x + thumb.width / 2, y); await p.mouse.down();
      await p.mouse.move(box.x + box.width * .76, y, { steps: 10 });
      assert.equal(await out.getAttribute('data-commits'), '0');
      await p.mouse.up(); assert.equal(await out.getAttribute('data-commits'), '1');
      assert.ok(Number(await range.inputValue()) > 70);
      await range.press('End'); assert.equal(await range.inputValue(), '100');
      await range.press('Home'); assert.equal(await range.inputValue(), '0');
      assert.equal(await out.getAttribute('data-commits'), '3');
    } },
];
