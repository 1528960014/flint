import assert from 'node:assert/strict';
import test from 'node:test';
import { summarize, windowCLS } from './metrics.mjs';

const baseline = () => ({
  start: 10, end: 200, inputs: [{ t: 10, type: 'pointerdown' }], dropped: 0,
  supported: { event: true, 'first-input': true, 'layout-shift': true, longtask: true },
  intervals: [16.7, 20, 16.7],
  entries: [
    { type: 'event', interactionId: 12, duration: 32 },
    { type: 'event', interactionId: 12, duration: 24 },
    { type: 'first-input', interactionId: 12, duration: 16 },
    { type: 'event', interactionId: 18, duration: 16 },
    { type: 'longtask', t: 15, duration: 54 },
  ],
});

test('INP groups events by real interaction ID; rAF >20 ms is strict', () => {
  const m = summarize(baseline());
  assert.deepEqual(m.failures, []);
  assert.equal(m.interactions, 2);
  assert.equal(m.inpMs, 32);
  assert.equal(m.slowFrameRatio, 0);
  assert.deepEqual(m.longTasks, { count: 1, longestMs: 54, totalMs: 54 });
});

test('exactly 2%, 0.02 or 100ms is not a pass', () => {
  const raw = baseline();
  raw.intervals = [21, ...Array(49).fill(16)];
  raw.entries.push({ type: 'layout-shift', t: 42, value: 0.02, hadRecentInput: false });
  raw.entries.push({ type: 'event', interactionId: 24, duration: 100 });
  const { failures, slowFrameRatio, inpMs, cls } = summarize(raw);
  assert.deepEqual([slowFrameRatio, cls, inpMs], [0.02, 0.02, 100]);
  assert.equal(failures.length, 3);
});

test('no/unsupported samples are not reported as zero; observer loss fails the gate', () => {
  const raw = { ...baseline(), intervals: [], supported: {}, entries: [], dropped: 1 };
  const m = summarize(raw);
  assert.deepEqual([m.inpMs, m.slowFrameRatio, m.cls, m.longTasks], [null, null, null, null]);
  assert.ok(m.failures.length >= 5);
  assert.ok(summarize({ ...baseline(), unsettled: true }).failures.length > 0);
  assert.ok(summarize({ ...baseline(), entries: [{ type: 'event', interactionId: 0, duration: 80 }] }).failures.length > 0);
});

test('CLS takes the worst session window, excluding recent input and respecting both time boundaries', () => {
  const shift = (t, value, hadRecentInput = false) => ({ t, value, hadRecentInput });
  assert.equal(windowCLS([shift(0, .01), shift(999, .02), shift(1500, .6, true), shift(1999, .01)]), .03);
  assert.equal(windowCLS(Array.from({ length: 8 }, (_, i) => shift(i * 900, .125))), .75);
});
