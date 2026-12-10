import assert from 'node:assert/strict';
import test from 'node:test';
import { distribution, summarize } from './report.mjs';

const processRow = (pid, cpuMs, memory = 1024) => ({
  pid, creationTicks: String(100000 + pid), cpuMs, workingSetBytes: memory, privateBytes: memory * 2,
});
function scene() {
  const snapshot = (time, n) => ({ fromMs: time, toMs: time + 2, processes: {
    renderer: [processRow(10, 100 + n * 25)], main: [processRow(11, 13)], daemon: [processRow(12, 5 + n)],
    gpu: [processRow(20, 5 + n * 2, 1100 - n * 100), processRow(21, 40 + n * 3, 800 + n * 50)],
  } });
  return { name: 'example', kind: 'interaction', startMs: 5, endMs: 1005,
    os: [snapshot(0, 0), snapshot(500, 1), snapshot(1005, 2)],
    ipc: ['rpc:a', 'event:b', 'rpc:a'].map(name => ({ name })),
    renderer: { appRafCallbacks: 3, appFrameTimes: [5, 25], probeFrameTimes: [10, 16, 28, 48, 88, 148],
      longTasks: [{ duration: 55 }, { duration: 70 }] } };
}

test('nearest rank; no observations are not a zero-ms P95', () => {
  assert.equal(distribution([]).p95, null);
  assert.equal(distribution(Array.from({ length: 20 }, (_, i) => 20 - i)).p95, 19);
});
test('CPU deltas sum per PID; memory peak is a simultaneous sum', () => {
  const s = summarize(scene());
  assert.equal(s.processes.main.cpuMs, 0);
  assert.equal(s.processes.renderer.cpuMs, 50);
  assert.equal(s.processes.gpu.cpuMs, 10);
  assert.equal(s.processes.gpu.peakWorkingSetBytes, 1900);
  assert.equal(s.processes.gpu.peakPrivateBytes, 3800);
  assert.equal(s.rafPerSecond, 3);
  assert.equal(s.ipcPerSecond, 3);
  assert.deepEqual(s.ipcTop, [['rpc:a', 2], ['event:b', 1]]);
  assert.equal(s.longMs.p95, 70);
  assert.deepEqual(s.frames.bins, [1, 1, 1, 1, 1]);
});
test('idle does not use synthetic frame probe timestamps', () => {
  const s = scene();
  s.kind = 'idle';
  s.renderer.appFrameTimes = [];
  assert.equal(summarize(s).frames.p95, null);
});
test('a reused PID, counter reset or uncovered window cannot produce a baseline', () => {
  const s = scene();
  s.os[1].processes.gpu[1].creationTicks = '99';
  assert.throws(() => summarize(s), /PID reuse/);
  const r = scene();
  r.os[1].processes.renderer[0].cpuMs = 0;
  assert.throws(() => summarize(r), /CPU counter reset/);
  const w = scene();
  w.endMs = 5000;
  assert.throws(() => summarize(w), /do not cover/);
});
