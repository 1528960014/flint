export const LIMITS = Object.freeze({ frameBudgetMs: 20, slowFrameRatio: 0.02, cls: 0.02, inpMs: 100 });

// Web Vitals session windows, reset at a gap of 1s or span of 5s, ignoring user-initiated shifts.
export function windowCLS(shifts) {
  let first, previous, sum = 0, worst = 0;
  for (const e of shifts.filter(e => !e.hadRecentInput).sort((a, b) => a.t - b.t)) {
    if (first === undefined || e.t - previous >= 1000 || e.t - first >= 5000) {
      first = e.t; sum = 0;
    }
    previous = e.t;
    sum += e.value;
    worst = Math.max(worst, sum);
  }
  return worst;
}

export function summarize(raw) {
  const { intervals, entries, supported } = raw;
  const frames = intervals.length;
  const slowFrames = intervals.filter(ms => ms > LIMITS.frameBudgetMs).length;
  const slowFrameRatio = frames ? slowFrames / frames : null;
  const shifts = entries.filter(e => e.type === 'layout-shift');
  const cls = supported['layout-shift'] ? windowCLS(shifts) : null;
  const tasks = entries.filter(e => e.type === 'longtask');
  const longTasks = supported.longtask ? {
    count: tasks.length, longestMs: Math.max(0, ...tasks.map(e => e.duration)),
    totalMs: tasks.reduce((sum, e) => sum + e.duration, 0),
  } : null;
  const interactions = new Map();
  for (const e of entries) {
    if ((e.type !== 'event' && e.type !== 'first-input') || !(e.interactionId > 0)
        || !Number.isFinite(e.duration) || e.duration < 0) continue;
    interactions.set(e.interactionId, Math.max(interactions.get(e.interactionId) ?? 0, e.duration));
  }
  const durations = [...interactions.values()].sort((a, b) => b - a);
  // Each script uses <50 interactions, so p98 is the worst observed interaction, not a mean
  // or a handler timer. first-input can cover a first interaction below the event floor.
  const candidate = durations[Math.floor(durations.length / 50)];
  const inpMs = supported.event && candidate > 0 ? candidate : null;
  const failures = [];
  if (!raw.inputs.length || raw.start === null || !(raw.end > raw.start)) failures.push('未捕获有效的真实输入窗口');
  if (raw.dropped) failures.push('PerformanceObserver 丢失记录');
  if (raw.unsettled) failures.push('目标状态仍在逐帧变化，交互尾段未收束');
  if (slowFrameRatio === null) failures.push('没有 rAF 间隔样本');
  else if (slowFrameRatio >= LIMITS.slowFrameRatio) failures.push('慢帧占比 ≥ 2%');
  if (cls === null) failures.push('Layout Instability API 不可用');
  else if (cls >= LIMITS.cls) failures.push('CLS ≥ 0.02');
  if (!longTasks) failures.push('Long Tasks API 不可用');
  if (inpMs === null) failures.push('INP 不可用：没有可量化的 Event Timing interactionId 样本');
  else if (inpMs >= LIMITS.inpMs) failures.push('INP ≥ 100ms');
  return { frames, slowFrames, slowFrameRatio, cls, shifts: shifts.length, longTasks,
    interactions: durations.length, inpMs, failures };
}
