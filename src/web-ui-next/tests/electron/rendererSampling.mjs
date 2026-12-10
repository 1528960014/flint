import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

// A real renderer trace, not a count from a wrapped (and possibly cached) JS
// API. UserTiming marks identify this page/thread and delimit the idle window.
export async function checkIdleFrames(wc, evaluate) {
  const events = [];
  let complete;
  const done = new Promise(resolve => { complete = resolve; });
  const listen = (_, method, params) => {
    if (method === 'Tracing.tracingComplete') complete();
    if (method === 'Tracing.dataCollected') events.push(...params.value.filter(e =>
      e.name === 'FireAnimationFrame' || e.name.startsWith('qa-idle-')));
  };
  wc.debugger.on('message', listen);
  try {
    await wc.debugger.sendCommand('Tracing.start', { categories: 'devtools.timeline,blink.user_timing', transferMode: 'ReportEvents' });
    await evaluate(() => new Promise(resolve => requestAnimationFrame(() => { performance.mark('qa-idle-probe'); resolve(true); })));
    await sleep(400); // exclude the calibration frame and any startup transition
    await evaluate(() => performance.mark('qa-idle-start').startTime);
    await sleep(10050);
    await evaluate(() => performance.mark('qa-idle-end').startTime);
    await wc.debugger.sendCommand('Tracing.end');
    await done;
  } finally { wc.debugger.off('message', listen); }
  const mark = name => events.find(e => e.name === 'qa-idle-' + name);
  const probe = mark('probe'), start = mark('start'), end = mark('end');
  assert.ok(probe && start && end && end.ts - start.ts >= 10000000, 'need a ten-second renderer interval');
  const frames = events.filter(e => e.name === 'FireAnimationFrame' && e.pid === start.pid && e.tid === start.tid);
  assert.ok(frames.some(e => e.ts <= probe.ts && e.ts + e.dur >= probe.ts), 'trace must see the calibration callback');
  assert.equal(frames.filter(e => e.ts >= start.ts && e.ts < end.ts).length, 0, 'unexpected idle renderer frame callback');
  console.log('PASS: settled Home, 10s renderer trace, 0 FireAnimationFrame callbacks.');
}

// Composite resolved CSS colors at the sampled controls, including the nav
// indicator (a sibling layer). These are role/neighbor pairs, not an audit of
// every composited pixel of an occluded workbench or of custom user skins.
export function measureContrast() {
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const fill = color => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); };
  const lum = () => Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3), (n, i) => {
    const v = n / 255;
    return [0.2126, 0.7152, 0.0722][i] * (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  }).reduce((a, b) => a + b);
  const ratio = (color, ground) => {
    const chain = [];
    for (let n = ground; n; n = n.parentElement) chain.unshift(n);
    ctx.clearRect(0, 0, 1, 1);
    for (const node of chain) {
      fill(getComputedStyle(node).backgroundColor);
      if (node.matches('[data-scene-nav-rail]') && ground.closest('[data-scene-nav][aria-current]'))
        fill(getComputedStyle(node.querySelector('[data-slot="sliding-pill"]')).backgroundColor);
    }
    const bg = lum();
    fill(color);
    const fg = lum();
    return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
  };
  const text = {}, nontext = {};
  for (const [name, selector, placeholder] of [
    ['reply', '[data-reply-body] p'], ['user', '.bg-user-msg-surface'],
    ['composer placeholder', '[aria-label="消息草稿"]', true], ['palette key', 'header kbd'],
    ['button', '#flint-sidebar [data-variant="primary"]'], ['nav', '[data-scene-nav][aria-current]'],
    ['portal', '[data-slot="dialog-description"]'], ['disabled import', '[data-slot="dialog-content"] [data-variant="primary"]:disabled'],
  ]) {
    const el = document.querySelector(selector);
    if (!el) throw Error('Missing contrast sample: ' + selector);
    const ink = el.querySelector('[data-slot="button-label"]') ?? el;
    text[name] = ratio(getComputedStyle(ink, placeholder ? '::placeholder' : null).color, ink);
  }
  const el = document.querySelector('[aria-label="明暗外观模式"]');
  const style = getComputedStyle(el);
  // PressScale keeps the native focus ring on its button and paints the
  // contrasting control boundary on its child. Measure both actual pixels.
  const face = el.querySelector(':scope > [data-slot="press-scale-face"]') ?? el;
  const edge = getComputedStyle(face);
  if (!el.matches(':focus-visible') || style.outlineStyle !== 'solid' || parseFloat(style.outlineWidth) < 2 ||
      edge.borderTopStyle !== 'solid' || parseFloat(edge.borderTopWidth) <= 0)
    throw Error('Expected a focused Select and a painted control edge');
  nontext['keyboard focus on card'] = ratio(style.outlineColor, el.parentElement);
  nontext['control edge, outside'] = ratio(edge.borderTopColor, face.parentElement);
  nontext['control edge, inside'] = ratio(edge.borderTopColor, face);
  const icon = document.querySelector('header [aria-label="打开设置"] svg');
  nontext['settings icon'] = ratio(getComputedStyle(icon).stroke, icon);
  return { text, nontext };
}
