import assert from 'node:assert/strict';
const url = '/src/ui/primitives/__tests__/visual/overlays.html';
const setup = p => p.getByRole('heading', { name: '弹层与通知' }).waitFor();
const slot = (p, name) => p.locator('[data-slot="' + name + '"]');
const focus = (p, name) => p.locator('[data-slot="' + name + '"]:focus').waitFor();

export const overlayScenes = [{
  url, setup, id: 'arc-overlays', title: '真实原语组合 · 嵌套菜单与锚边提示',
  steps: '打开详情及菜单，Esc 两次逐层返回。再开 Popover、用键盘看 HoverCard 与 Tooltip，不产生额外焦点。',
  async drive(p) {
    const dialog = slot(p, 'dialog-content');
    await slot(p, 'dialog-trigger').click(); await dialog.waitFor(); await slot(p, 'menu-trigger').click();
    await slot(p, 'menu-content').waitFor(); await p.keyboard.press('Escape');
    await focus(p, 'menu-trigger'); assert.equal(await dialog.getAttribute('inert'), null);
    await p.keyboard.press('Escape'); await focus(p, 'dialog-trigger');
    await slot(p, 'popover-trigger').click(); await slot(p, 'popover-content').waitFor();
    const origin = await slot(p, 'popover-content').evaluate(n => getComputedStyle(n).getPropertyValue('--transform-origin').trim());
    assert.ok(origin, 'missing Base collision-aware origin');
    await p.keyboard.press('Escape'); await focus(p, 'popover-trigger');
    await p.keyboard.press('Tab'); await slot(p, 'hover-card-content').waitFor(); await focus(p, 'hover-card-trigger');
    await p.keyboard.press('Escape'); await p.keyboard.press('Tab');
    await slot(p, 'tooltip-content').waitFor();
    assert.equal(await slot(p, 'tooltip-content').locator('button,a[href],input,[tabindex="0"]').count(), 0);
    return { anchorOrigin: origin, escapeLayers: 2 };
  }, check: obs => assert.ok(obs.anchorOrigin),
}, {
  url, setup, id: 'arc-toast', title: '真实原语组合 · Toast 堆叠与滑出',
  steps: '输入草稿并提交三条通知；短拖中条检查回弹，再长拖移除；核对补位、剩余两条和未变的输入值。',
  async drive(p) {
    const input = p.getByRole('textbox', { name: '草稿' });
    await input.fill('draft'); await input.press('Enter');
    const toast = name => slot(p, 'toast').filter({ hasText: '已保存 · ' + name });
    const middle = toast('二'), top = toast('一'), last = toast('三');
    await middle.waitFor(); assert.ok(await input.evaluate(n => n === document.activeElement));
    const box = l => l.boundingBox();
    const drag = async dx => {
      const b = await box(middle), x = b.x + b.width / 2, y = b.y + b.height / 2;
      await p.mouse.move(x, y); await p.mouse.down(); await p.mouse.move(x + dx, y, { steps: 5 });
    };
    // Wait for actual resting slots, not an arbitrary sampling delay.
    await p.waitForFunction(() => [...document.querySelectorAll('[data-slot=toast]')].length === 3 &&
      [...document.querySelectorAll('[data-slot=toast]')].every(n => !n.getAnimations().length &&
      getComputedStyle(n.parentElement).transform === 'none'));
    const before = await box(top), base = await box(last), m = await box(middle);
    assert.ok(before.y + before.height <= m.y + 1 && m.y + m.height <= base.y + 1, 'overlapping toast stack');
    await drag(24);
    assert.ok(await middle.evaluate(el => new DOMMatrixReadOnly(getComputedStyle(el).transform).m41 > 0));
    await p.mouse.up();
    await p.waitForFunction(() => {
      const el = [...document.querySelectorAll('[data-slot=toast]')].find(n => n.textContent.includes('二'));
      return el && !el.getAnimations().length && getComputedStyle(el).transform === 'none';
    });
    await drag(80); await p.mouse.up(); await middle.waitFor({ state: 'detached' });
    await p.waitForFunction(() => [...document.querySelectorAll('[data-slot=toast-stack-slot]')]
      .every(n => getComputedStyle(n).transform === 'none'));
    const after = await box(top);
    assert.ok(Math.abs(after.y - m.y) <= 1 && Math.abs((await box(last)).y - base.y) <= 1, 'incorrect survivor slots');
    assert.equal(await input.inputValue(), 'draft');
    return { remaining: await slot(p, 'toast').count(), shortSwipeReturned: true, topShiftPx: after.y - before.y };
  }, check: obs => assert.equal(obs.remaining, 2),
}, {
  url, setup, id: 'arc-policy', title: '真实 Dialog · 在途减动效与恢复',
  steps: '从键盘打开，在运动中切根 reduce；还焦后仅开启系统 reduce 重开，验证静止、键盘焦点与恢复不补播。',
  async drive(p) {
    const trigger = slot(p, 'dialog-trigger'), dialog = slot(p, 'dialog-content');
    await trigger.focus();
    const active = p.waitForFunction(() => document.querySelector('[data-slot=dialog-content]')?.getAnimations()
      .some(a => a.currentTime > 0 && a.playState === 'running'));
    await Promise.all([active, p.keyboard.press('Enter')]);
    await p.evaluate(() => document.documentElement.setAttribute('data-flint-reduced-motion', 'reduce'));
    const rest = () => p.waitForFunction(() => {
      const node = document.querySelector('[data-slot=dialog-content]');
      return node && !node.getAnimations().length && getComputedStyle(node).transform === 'none' &&
        Number(getComputedStyle(node).opacity) === 1 && node.contains(document.activeElement);
    });
    await rest(); await p.keyboard.press('Escape'); await focus(p, 'dialog-trigger');
    await p.emulateMedia({ reducedMotion: 'reduce' });
    await p.evaluate(() => document.documentElement.removeAttribute('data-flint-reduced-motion'));
    await p.keyboard.press('Enter'); await rest();
    await p.emulateMedia({ reducedMotion: 'no-preference' }); await rest();
    assert.equal(await dialog.getAttribute('aria-hidden'), null);
    return { appInterrupted: true, systemStatic: true, resumeReplayed: false };
  }, check: obs => assert.ok(obs.appInterrupted && obs.systemStatic && !obs.resumeReplayed),
}];
