import assert from 'node:assert/strict';
const slot = name => '[data-slot="' + name + '"]';
const frame = p => p.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok))));
const mark = (p, name) => p.locator(slot(name)).evaluate(el => Number(el.style.getPropertyValue('--flint-mark')));
const scale = locator => locator.evaluate(el => new DOMMatrix(getComputedStyle(el).transform).a);
const show = (p, name, state) => p.evaluate(([n, s]) => window.laneShow(n, s), [name, state]);

async function checkIme(p) {
  const metrics = {};
  const cdp = await p.context().newCDPSession(p);
  try {
    for (const field of ['input', 'textarea']) {
      const node = p.locator(slot(field)), out = p.getByTestId('out');
      await node.focus();
      await p.evaluate(() => {
        window.bImeTrace = [];
        for (const t of ['keydown','compositionstart','compositionend','submit']) {
          const record = e => window.bImeTrace.push([t, e.key ?? null, e.isComposing ?? null]);
          document.addEventListener(t, record, { capture: true, signal: (window.bImeEvents ??= new AbortController()).signal });
        }
      });
      const prev = Number(await out.getAttribute('data-submits'));
      await cdp.send('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 });
      await p.keyboard.press('Control+k'); await p.keyboard.press('Enter');
      const compositionSubmits = Number(await out.getAttribute('data-submits')) - prev;
      assert.equal(compositionSubmits, 0, field + ': composing Enter submitted: ' + JSON.stringify(await p.evaluate(() => window.bImeTrace)));
      assert.equal(await out.getAttribute('data-shortcuts'), '0');
      await cdp.send('Input.insertText', { text: '中文' });
      await p.keyboard.press('Enter');
      assert.equal(Number(await out.getAttribute('data-submits')), prev + 1, field + ': next Enter lost');
      metrics[field] = { compositionSubmits, nextEnterSubmits: 1, events: await p.evaluate(() => { window.bImeEvents.abort(); delete window.bImeEvents; return window.bImeTrace; }) };
    }
  } finally { await cdp.detach(); }
  return metrics;
}

async function checkPressAndMarks(p) {
  const save = p.getByTestId('save'), face = save.locator(slot('press-scale-face'));
  const host = await save.boundingBox();
  await save.hover(); await p.mouse.down();
  await p.waitForFunction(() => new DOMMatrix(getComputedStyle(document.querySelector('[data-testid=save] [data-slot=press-scale-face]')).transform).a < .985);
  const pressed = await scale(face);
  assert.deepEqual(await save.boundingBox(), host);
  await p.mouse.move(1, 1); await p.mouse.up();
  await p.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid=save] [data-slot=press-scale-face]')).transform === 'none');
  assert.equal(await p.getByTestId('out').getAttribute('data-writes'), '0');

  const input = p.locator(slot('input'));
  await input.click();
  assert.equal(await input.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
  await p.keyboard.press('Tab'); await p.keyboard.press('Shift+Tab');
  assert.equal(await input.evaluate(el => getComputedStyle(el).outlineWidth), '2px');

  const toggle = p.getByRole('switch'); await toggle.click();
  await p.waitForFunction(() => Number(document.querySelector('[data-slot=switch-thumb]').style.getPropertyValue('--flint-mark')) > .1);
  const first = await mark(p, 'switch-thumb');
  await toggle.click();
  await p.waitForFunction(() => document.querySelector('[data-slot=switch-thumb]').style.getPropertyValue('--flint-mark') === '0');
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');

  const range = p.getByRole('slider'), thumb = await p.locator(slot('slider-thumb')).boundingBox();
  const x = thumb.x + thumb.width / 2, y = thumb.y + thumb.height / 2;
  await p.mouse.move(x, y); await p.mouse.down(); await p.mouse.move(x + 52, y, { steps: 6 });
  await p.waitForFunction(() => Number(document.querySelector('[data-slot=slider-face]').style.getPropertyValue('--flint-mark')) >= .99);
  const releasedValue = await range.inputValue();
  await p.evaluate(() => {
    const el = document.querySelector('[data-slot=slider-face]');
    window.bRelease = [];
    window.addEventListener('pointerup', () => {
      const start = performance.now();
      function sample(t) {
        const n = Number(el.style.getPropertyValue('--flint-mark'));
        window.bRelease.push([t - start, n]);
        if (n !== 0 && t - start < 1500) requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    }, { once: true });
  });
  await p.mouse.up();
  await p.waitForFunction(() => window.bRelease.length > 1 && window.bRelease.at(-1)[1] === 0);
  const trajectory = await p.evaluate(() => window.bRelease);
  const overshoot = Math.max(0, -Math.min(...trajectory.map(([,n]) => n)));
  assert.ok(overshoot <= .06, 'release overshoot'); assert.equal(await range.inputValue(), releasedValue);
  assert.equal(await p.getByTestId('out').getAttribute('data-commits'), '1');
  return { button: { target: host, pressedScale: pressed, cancelledWrites: 0 }, firstSwitchSample: first,
    slider: { releasedValue, commits: 1, normalizedOvershoot: overshoot, samples: trajectory } };
}

async function checkReduce(p) {
  const results = {};
  for (const mode of ['system', 'app']) {
    const save = p.getByTestId('save'), face = save.locator(slot('press-scale-face'));
    await save.hover(); await p.mouse.down();
    await p.waitForFunction(() => new DOMMatrix(getComputedStyle(document.querySelector('[data-testid=save] [data-slot=press-scale-face]')).transform).a < .99);
    if (mode === 'app') await p.evaluate(() => document.documentElement.dataset.flintReducedMotion = 'reduce');
    else await p.emulateMedia({ reducedMotion: 'reduce' });
    await frame(p);
    assert.equal(await scale(face), 1);
    await p.mouse.move(1, 1); await p.mouse.up();
    const toggle = p.getByRole('switch'); await toggle.click();
    const target = await toggle.getAttribute('aria-checked') === 'true' ? 1 : 0;
    assert.equal(await mark(p, 'switch-thumb'), target);
    await p.getByRole('checkbox').click();
    const path = p.locator('[data-slot=checkbox-indicator] path').first();
    assert.ok(await path.evaluate(el => parseFloat(getComputedStyle(el).transitionDuration) <= .00001));
    await save.click(); await frame(p);
    assert.equal(await p.locator(slot('busy-mark')).evaluate(el => el.getAnimations().length), 0);
    assert.equal(await p.locator(slot('skeleton-content')).evaluate(el => getComputedStyle(el).opacity), '0');
    await p.getByTestId('resolve').click(); await frame(p);
    assert.equal(await p.locator(slot('skeleton-content')).evaluate(el => getComputedStyle(el).opacity), '1');
    results[mode] = { interruptedPressScale: 1, thumbAtTarget: true, loopingBusyAnimations: 0, revealedOpacity: 1 };
    if (mode === 'app') await p.evaluate(() => { delete document.documentElement.dataset.flintReducedMotion; });
    else await p.emulateMedia({ reducedMotion: 'no-preference' });
    await frame(p);
  }
  return results;
}

async function checkReveal(p) {
  const out = p.getByTestId('out'), reserved = p.getByTestId('reserved'), save = p.getByTestId('save');
  const initial = { anchor: await out.boundingBox(), reserved: await reserved.boundingBox(), button: await save.boundingBox() };
  await save.click();
  assert.deepEqual(await reserved.boundingBox(), initial.reserved); assert.deepEqual(await save.boundingBox(), initial.button);
  await p.waitForTimeout(550); // asynchronous response OUTSIDE hadRecentInput; not a perf-sampler window
  const reveal = await p.evaluate(async () => {
    const root = document.querySelector('[data-testid=reserved]'), next = document.querySelector('[data-testid=out]');
    const opacity = slot => Number(getComputedStyle(root.querySelector('[data-slot=skeleton-' + slot + ']')).opacity);
    const shifts = [], frames = [];
    if (!PerformanceObserver.supportedEntryTypes.includes('layout-shift')) throw Error('CLS missing');
    const observer = new PerformanceObserver(list => shifts.push(...list.getEntries().map(e => e.value)));
    observer.observe({ type: 'layout-shift' });
    const start = performance.now();
    document.querySelector('[data-testid=resolve]').click();
    for (;;) {
      const t = await new Promise(ok => requestAnimationFrame(ok));
      const rect = root.getBoundingClientRect();
      frames.push([t - start, rect.width, rect.height, next.getBoundingClientRect().top, opacity('content'), opacity('mask')]);
      if ((frames.at(-1)[4] === 1 && frames.at(-1)[5] === 0) || t - start > 1200) break;
    }
    shifts.push(...observer.takeRecords().map(e => e.value)); observer.disconnect();
    return { shifts, frames };
  });
  assert.ok(reveal.frames.some(f => f[4] > 0 && f[4] < 1 && f[5] > 0 && f[5] < 1), 'missing crossfade');
  for (const [, w, h, y] of reveal.frames) assert.deepEqual([w, h, y], [initial.reserved.width, initial.reserved.height, initial.anchor.y]);
  assert.equal(reveal.shifts.reduce((a,b) => a+b,0), 0);
  return { reserved: initial.reserved, buttonWidth: initial.button.width, unfilteredLayoutShift: 0, frames: reveal.frames };
}

async function checkPalettes(p) {
  const samples = [];
  for (const id of ['flint-paper', 'flint-obsidian', 'flint-prism-obsidian', 'flint-prism-warm', 'flint-prism-crystal', 'flint-prism-alabaster']) {
    for (const mode of ['light', 'dark']) {
      const result = await p.evaluate(async ([id, mode]) => {
        // Read the settled palette, not the first frame of a transition out of
        // the previous skin. Do not use a handler timer or an assumed color.
        window.laneSkin(id, mode);
        await new Promise(ok => requestAnimationFrame(ok));
        await Promise.all(document.getAnimations().filter(a => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a => a.finished.catch(() => {})));
        const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
        const lum = css => {
          ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1);
          const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, x => x / 255)
            .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
          return .2126 * r + .7152 * g + .0722 * b;
        };
        const ratio = (a, b) => (Math.max(a,b) + .05) / (Math.min(a,b) + .05);
        const input = document.querySelector('[data-slot=input]'), f = getComputedStyle(input);
        const face = document.querySelector('[data-testid=save] [data-slot=press-scale-face]'), s = getComputedStyle(face);
        return { id, mode, field: ratio(lum(f.color), lum(f.backgroundColor)),
          placeholder: ratio(lum(getComputedStyle(input, '::placeholder').color), lum(f.backgroundColor)),
          focus: ratio(lum(f.getPropertyValue('--flint-accent').trim()), lum(f.backgroundColor)),
          edge: ratio(lum(f.borderColor), lum(f.backgroundColor)), primary: ratio(lum(s.color), lum(s.backgroundColor)) };
      }, [id,mode]);
      assert.ok(Math.min(result.edge, result.focus) >= 3 && Math.min(result.primary, result.field, result.placeholder) >= 4.5, JSON.stringify(result));
      samples.push(result);
    }
  }
  return samples;
}

export async function checkControls(p) {
  const physical = await checkPressAndMarks(p);
  const reduced = await checkReduce(p);
  const reveal = await checkReveal(p);
  const ime = await checkIme(p);
  const palettes = await checkPalettes(p);
  await p.setViewportSize({ width: 300, height: 260 });
  await show(p, 'Button', 'long'); await p.keyboard.press('Tab');
  const button = p.getByRole('button'), tooltip = p.locator(slot('overflow-tooltip'));
  await tooltip.waitFor(); assert.equal(await tooltip.textContent(), await button.textContent());
  assert.equal(await tooltip.getAttribute('role'), 'tooltip');
  assert.ok((await button.getAttribute('aria-describedby')).split(' ').includes(await tooltip.getAttribute('id')));
  await p.keyboard.press('Escape'); await tooltip.waitFor({ state: 'hidden' });
  assert.ok(await button.evaluate(el => document.activeElement === el));
  // DOM text alone does not mean the closed native select paints its label.
  await show(p, 'NativeSelect', 'empty');
  const emptyLabel = await p.locator('select:disabled').evaluate(el => el.selectedOptions[0]?.label);
  assert.equal(emptyLabel, '暂无可选项');

  // A gradient with transparent stripes over a solid accent is still visually 100%.
  await show(p, 'Progress', 'loading');
  const indicator = p.locator(slot('progress-indicator'));
  const pattern = await indicator.evaluate(el => {
    const style = getComputedStyle(el);
    return { image: style.backgroundImage, base: style.backgroundColor };
  });
  assert.match(pattern.image, /repeating-linear-gradient/);
  assert.equal(pattern.base, 'rgba(0, 0, 0, 0)');
  assert.equal(await p.getByRole('progressbar').getAttribute('aria-valuenow'), null);
  return { physical, reduced, reveal, ime, palettes, fullLabelOnKeyboardFocus: true, emptyLabel, indeterminatePattern: pattern };
}
