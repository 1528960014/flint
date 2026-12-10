import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkIdleFrames, measureContrast } from './rendererSampling.mjs';

// Runs against dist in a disposable profile. The bridge only supplies data.
export async function verifyRendererPolish(win, evaluate, wait) {
  const wc = win.webContents;
  const click = async (selector, label = null) => {
    const point = await evaluate(([s, label]) => {
      const el = [...document.querySelectorAll(s)].find(n => n.checkVisibility() && (label === null || n.textContent.includes(label)));
      if (!el) throw Error('Missing visible control: ' + [s, label]);
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, [selector, label]);
    for (const type of ['mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent',
      { ...point, type, button: 'left', clickCount: 1 });
  };
  const key = async (key, modifiers = 0) => {
    const vk = { Tab: 9, Enter: 13, Escape: 27, ArrowDown: 40, k: 75 }[key];
    for (const type of ['rawKeyDown', 'keyUp']) await wc.debugger.sendCommand('Input.dispatchKeyEvent',
      { type, key, code: key === 'k' ? 'KeyK' : key, windowsVirtualKeyCode: vk, modifiers });
  };
  const ready = async selector => { await wait(selector); await sleep(240); };
  const choose = async (control, label) => {
    await click(control); await ready(control + '[aria-expanded="true"]');
    const popup = await evaluate(s => CSS.escape(document.querySelector(s).getAttribute('aria-controls')), control);
    await click('#' + popup + ' [data-slot="select-item"]', label);
    await wait(control + '[aria-expanded="false"]');
    await sleep(240);
  };
  win.setSize(1440, 900);
  await ready('[data-slot="number-ticker"]');
  await checkIdleFrames(wc, evaluate);
  await click('[data-session-id="qa-polish"] button');
  const thinking = '[data-thinking-row] button';
  await ready(thinking);

  const geometry = () => evaluate(() => {
    const paragraphs = [...document.querySelectorAll('[data-reply-body]')].map(el => el.querySelector('p'));
    const x = paragraphs.map(p => {
      const range = document.createRange();
      range.setStart(p.firstChild, 0); range.setEnd(p.firstChild, 1);
      return range.getBoundingClientRect().left;
    });
    const rtl = document.documentElement.dir === 'rtl';
    const icon = document.querySelector('[data-thinking-row] svg').getBoundingClientRect();
    const body = paragraphs[0].getBoundingClientRect();
    const gap = rtl ? icon.left - body.right : body.left - icon.right;
    let view = paragraphs[0].parentElement;
    while (view && getComputedStyle(view).overflowY !== 'auto') view = view.parentElement;
    const clip = view.getBoundingClientRect();
    return { x, gap, fits: icon.left >= clip.left && icon.right <= clip.right };
  });
  // Identical first paragraphs. Measure actual character ranges and exercise
  // the real disclosure button at each zoom, not style/DOM snapshots.
  let worstDelta = 0;
  for (const width of [1440, 600]) {
    win.setSize(width, width === 600 ? 760 : 900);
    for (const dir of ['ltr', 'rtl']) {
      await evaluate(d => { document.documentElement.dir = d; }, dir);
      for (const zoom of [1, 1.25, 1.5, 2]) {
        wc.setZoomFactor(zoom); await sleep(300);
        const before = await geometry();
        assert.equal(before.x.length, 2);
        const delta = Math.abs(before.x[0] - before.x[1]);
        worstDelta = Math.max(delta, worstDelta);
        assert.ok(delta <= 1 && before.gap >= 3 && before.fits,
          'Reply/gutter ' + [width, dir, zoom, JSON.stringify(before)].join(' '));
        await click(thinking); await ready(thinking + '[aria-expanded="true"]');
        assert.deepEqual((await geometry()).x, before.x);
        await click(thinking); await ready(thinking + '[aria-expanded="false"]');
        assert.deepEqual((await geometry()).x, before.x);
      }
    }
  }
  console.log('PASS: 1440/600 × LTR/RTL × 4 zoom levels; max first-character delta ' +
    worstDelta.toFixed(3) + ' CSS px; opening/closing preserves X.');
  await evaluate(() => { document.documentElement.dir = 'ltr'; });
  wc.setZoomFactor(1); win.setSize(1440, 900); await ready('#flint-sidebar:not([hidden])');

  // Resizing alone must not open a modal or discard the retained resource.
  const link = '[data-reply-body] button';
  const nav = '[aria-controls="flint-sidebar"]';
  const sheet = '[data-slot="sheet-content"]';
  await click(link); await ready('[data-pane-id="secondary"]');
  const resource = await evaluate(() => document.querySelector('[data-pane-id="secondary"]').dataset.resourceId);
  win.setSize(600, 760); await ready('[aria-label="查看只读预览"]');
  assert.equal(await evaluate(s => !!document.querySelector(s), sheet), false);
  win.setSize(1440, 900); await ready('[data-pane-id="secondary"]');
  assert.equal(await evaluate(() => document.querySelector('[data-pane-id="secondary"]').dataset.resourceId), resource);
  win.setSize(600, 760); await ready('[aria-label="查看只读预览"]');
  await click('[aria-label="查看只读预览"]'); await ready(sheet + ' [data-pane-id="secondary"]');
  await key('Escape'); await wait(link + ':focus');
  await click(nav); await ready(sheet + ' [data-scene-nav="chat"]');
  await key('Escape'); await wait(nav + ':focus');
  await click(nav); await ready(sheet + ' [data-scene-nav="chat"]');
  await click('[data-scene-nav="chat"]'); await sleep(240);
  assert.equal(await evaluate(s => !!document.querySelector(s), sheet), false);
  win.setSize(1440, 900); await ready('#flint-sidebar:not([hidden])');

  // Chromium composition (not an OS candidate-picker test), keyboard active
  // descendant and dismissal back to the real top-bar launcher.
  const launcher = '[aria-label="打开全局搜索"]';
  const input = '[data-slot="command-input"]';
  await click(launcher); await ready(input + ':focus');
  await key('ArrowDown'); await wait(input + '[aria-activedescendant]');
  await evaluate(s => document.querySelector(s).addEventListener('compositionend', e => { e.target.dataset.qaCommitted = 'true'; }, { once: true }), input);
  await wc.debugger.sendCommand('Input.imeSetComposition', { text: '设置', selectionStart: 2, selectionEnd: 2 });
  await wait('[data-slot="command-item"]');
  await key('Enter'); await wait(input + ':focus');
  await wc.debugger.sendCommand('Input.insertText', { text: '设置' });
  await ready(input + '[data-qa-committed]'); // a separate Escape after the IME has settled
  await key('Escape'); await wait(launcher + ':focus');
  await key('k', 2); await ready(input + ':focus');
  await key('Escape'); await wait(launcher + ':focus');
  console.log('PASS: dock/Sheet navigation, Escape and focus restoration; keyboard/IME command paths.');

  const setMedia = value => wc.debugger.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
  const motion = () => evaluate(() => ({
    system: matchMedia('(prefers-reduced-motion: reduce)').matches,
    app: document.documentElement.dataset.flintReducedMotion,
    ms: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--flint-duration-normal')),
    transition: getComputedStyle(document.querySelector('[data-slot="sliding-pill"]')).transitionDuration,
  }));
  await setMedia('reduce');
  const system = await motion();
  assert.ok(system.system && system.app !== 'reduce' && system.ms === 0);
  await setMedia('no-preference');
  assert.ok((await motion()).ms > 0);

  await click('[aria-label="打开设置"]'); await ready('[data-skin-id]');
  const modeControl = '[aria-label="明暗外观模式"]';
  const ids = await evaluate(() => [...document.querySelectorAll('[data-skin-id]')].map(b => b.dataset.skinId));
  assert.equal(ids.length, 6);
  const minimum = { text: Infinity, nontext: Infinity };
  for (const id of ids) {
    await click('[data-skin-id="' + id + '"]');
    await wait('[data-skin-id="' + id + '"][aria-pressed="true"]');
    const current = await evaluate(() => document.documentElement.dataset.colorScheme);
    for (const mode of [current, current === 'dark' ? 'light' : 'dark']) {
      if (mode !== current) await choose(modeControl, mode === 'light' ? '浅色' : '深色');
      assert.equal(await evaluate(() => document.documentElement.dataset.colorScheme), mode);
      await click(modeControl); await ready('[data-slot="select-item"]');
      await key('Escape'); await wait(modeControl + ':focus'); // only the child list closed
      await key('Tab'); await key('Tab', 8); await wait(modeControl + ':focus-visible');
      const ratios = await evaluate(measureContrast);
      for (const [kind, samples] of Object.entries(ratios)) for (const [name, score] of Object.entries(samples)) {
        assert.ok(score >= (kind === 'text' ? 4.5 : 3), [id, mode, name, score].join(' '));
        minimum[kind] = Math.min(minimum[kind], score);
      }
    }
  }
  console.log('PASS: 12 skin/mode projections; minimum sampled text ' + minimum.text.toFixed(2) +
    ':1, icon/edge/focus ' + minimum.nontext.toFixed(2) + ':1.');

  await choose('[aria-label="动效偏好"]', '减弱动效');
  const app = await motion();
  assert.ok(!app.system && app.app === 'reduce' && app.ms === 0 && app.transition === system.transition);
  await key('Escape'); await ready('[role="alertdialog"]');
  await wait('[data-slot="alert-dialog-cancel"]:focus');
  for (const [mod, next] of [[0, 'action'], [0, 'cancel'], [8, 'action'], [8, 'cancel']]) {
    await key('Tab', mod);
    // Base's wrapping focus guard enqueues the destination for the next frame.
    await wait('[data-slot="alert-dialog-' + next + '"]:focus');
  }
  await key('Escape'); await ready('[data-skin-id]');
  assert.equal(await evaluate(() => !!document.querySelector('[role="alertdialog"]')), false);
  assert.equal((await motion()).app, 'reduce', 'cancel must keep unsaved preview');
  console.log('PASS: system/app reduce independently and dirty settings guard (Tab/Shift+Tab/Escape).');
}
