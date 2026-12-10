import assert from 'node:assert/strict';
import { roles } from './windows.mjs';

export const names = ['welcome', 'personal-overview', 'conversation', 'typing', 'fast-scroll',
  'session-switch', 'super-agent-entry', 'super-agent-refresh'];
const midpoint = s => (s.fromMs + s.toMs) / 2;
const intervals = times => times.slice(1).map((t, i) => t - times[i]);
const cuts = [8.4, 16.7, 33.4, 50];
export function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const q = pct => sorted.length ? sorted[Math.ceil(pct * sorted.length) - 1] : null;
  return { n: sorted.length, p50: q(.50), p95: q(.95), p99: q(.99), max: q(1) };
}

export function summarize(s) {
  const seconds = (s.endMs - s.startMs) / 1000;
  const first = s.os[0], last = s.os.at(-1);
  const osSeconds = (midpoint(last) - midpoint(first)) / 1000;
  assert.ok(seconds > 0 && osSeconds > 0 && s.os.length >= 2);
  // OS reads straddle the renderer window; retain the real boundary skew in the JSON.
  assert.ok(first.fromMs <= s.startMs && last.toMs >= s.endMs, 'OS samples do not cover ' + s.name);
  const processes = {};
  for (const role of roles) {
    const samples = s.os.map(p => p.processes[role]);
    const base = samples[0];
    assert.ok(base.length > 0);
    for (let i = 0; i < samples.length; i++) {
      assert.equal(samples[i].length, base.length);
      for (const [j, p] of samples[i].entries()) {
        assert.equal(p.pid, base[j].pid);
        assert.equal(p.creationTicks, base[j].creationTicks, 'PID reuse in ' + role);
        if (i) assert.ok(p.cpuMs >= samples[i - 1][j].cpuMs, 'CPU counter reset');
      }
    }
    const sum = (rows, key) => rows.reduce((a, p) => a + p[key], 0);
    const cpuMs = sum(samples.at(-1), 'cpuMs') - sum(base, 'cpuMs');
    processes[role] = { pids: base.map(p => p.pid), cpuMs, oneCorePercent: cpuMs / (osSeconds * 10),
      peakWorkingSetBytes: Math.max(...samples.map(rows => sum(rows, 'workingSetBytes'))),
      peakPrivateBytes: Math.max(...samples.map(rows => sum(rows, 'privateBytes'))) };
  }
  const counts = new Map();
  for (const e of s.ipc) counts.set(e.name, 1 + (counts.get(e.name) || 0));
  const frames = intervals(s.kind === 'idle' ? s.renderer.appFrameTimes : s.renderer.probeFrameTimes);
  assert.ok(frames.every(n => Number.isFinite(n) && n > 0), 'Invalid frame samples');
  const bins = Array(cuts.length + 1).fill(0);
  for (const n of frames) { const i = cuts.findIndex(limit => n <= limit); bins[i < 0 ? cuts.length : i]++; }
  return { name: s.name, seconds, osSeconds, processes, raf: s.renderer.appRafCallbacks,
    rafPerSecond: s.renderer.appRafCallbacks / seconds, ipc: s.ipc.length, ipcPerSecond: s.ipc.length / seconds,
    ipcTop: [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)),
    longMs: distribution(s.renderer.longTasks.map(t => t.duration)),
    frames: { source: s.kind === 'idle' ? 'application RAF timestamps' : 'probe RAF timestamps',
      ...distribution(frames), upperBoundsMs: [...cuts, null], bins } };
}

const f = (n, places = 1) => n == null ? '—' : n.toFixed(places);
const mib = bytes => f(bytes / 1048576);
export function markdown(r) {
  const lines = ['# Flint Electron foreground baseline', '',
    r.startedAt + ' · Windows ' + r.machine.windows + ' · Electron ' + r.machine.electron +
      ' / Chromium ' + r.machine.chrome + ' · ' + r.machine.contentSize.join('×') + ' DIP @ ' + r.machine.scaleFactor + '×',
    'Adapter: ' + r.machine.glRenderer + '; ' + r.machine.displayFrequency + ' Hz. Blocked web requests: ' + r.blockedRequests + '.', '',
    'GPU compositing: ' + r.machine.gpuCompositing + '. Daemon spawn = ping = ' + r.lifecycle.pingPid +
      '; exit 0 (not killed); remaining run-owned daemon PIDs: 0.', '',
    '| Scene | s | Renderer ΔCPU ms | GPU | Main | Daemon | App RAF (Hz) | IPC (Hz) | >50 ms tasks | Task P95 ms | Frame P50/P95/P99 ms |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'];
  for (const s of r.summary) lines.push('| ' + [s.name, f(s.seconds, 2), ...roles.map(k => f(s.processes[k].cpuMs)),
    s.raf + ' (' + f(s.rafPerSecond) + ')', s.ipc + ' (' + f(s.ipcPerSecond) + ')', s.longMs.n, f(s.longMs.p95),
    [s.frames.p50, s.frames.p95, s.frames.p99].map(n => f(n)).join(' / ')].join(' | ') + ' |');
  lines.push('', 'Idle frame intervals are gaps between application RAF timestamps, not display FPS. ' +
    'Interactions use a separate frame probe; its callbacks are excluded from App RAF. — = no samples.', '',
    '## Peak working set / private committed memory (MiB)', '',
    '| Scene | Renderer | GPU | Main | Daemon |', '|---|---:|---:|---:|---:|');
  for (const s of r.summary) lines.push('| ' + [s.name, ...roles.map(k => mib(s.processes[k].peakWorkingSetBytes) +
    ' / ' + mib(s.processes[k].peakPrivateBytes))].join(' | ') + ' |');
  lines.push('', '## IPC top 5 and frame interval distribution', '',
    '| Scene | IPC command/channel × count | Intervals: ≤8.4 / ≤16.7 / ≤33.4 / ≤50 / >50 ms (exclusive bins) |',
    '|---|---|---:|');
  for (const s of r.summary) lines.push('| ' + [s.name, s.ipcTop.slice(0, 5).map(([k, n]) => '`' + k + '` × ' + n).join(', ') || '—',
    s.frames.bins.join(' / ')].join(' | ') + ' |');
  return lines.join('\n') + '\n';
}
