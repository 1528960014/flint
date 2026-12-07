const DURATIONS = { work: 25 * 60, break: 5 * 60 };
const state = {
  mode: 'work',
  total: DURATIONS.work,
  left: DURATIONS.work,
  running: false,
};

let timer = null;

function fmt(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function progressRatio() {
  return state.total > 0 ? Math.max(0, Math.min(1, 1 - state.left / state.total)) : 0;
}

function pushSurfaces() {
  const label = state.mode === 'work' ? '番茄专注' : '小憩休息';
  const timeText = fmt(state.left);
  const accent = state.mode === 'work' ? '#e4a85d' : '#57c79a';
  const prog = progressRatio();

  if (state.running) {
    window.sparkSurface?.updateIsland({
      title: `${label} · ${timeText}`,
      subtitle: state.mode === 'work' ? '专注进行中' : '放松眼睛',
      accentHex: accent,
      playing: true,
      progress: prog,
      force: true,
      actions: [
        { id: 'focus.toggle', label: '暂停', icon: 'pause', primary: true },
        { id: 'focus.reset', label: '重置', icon: 'reset' },
      ],
    }).catch(() => {});
    window.sparkSurface?.updateSidebarWidget({
      title: `${label} · ${timeText}`,
      subtitle: '进行中',
      accentHex: accent,
      playing: true,
      progress: prog,
      primaryAction: { id: 'focus.toggle', label: '暂停', icon: 'pause' },
    }).catch(() => {});
  }
}

function render() {
  const clock = document.getElementById('focus-clock');
  const fill = document.getElementById('focus-progress-fill');
  const toggle = document.getElementById('btn-toggle');
  if (clock) clock.textContent = fmt(state.left);
  if (fill) fill.style.width = `${(progressRatio() * 100).toFixed(1)}%`;
  if (toggle) toggle.textContent = state.running ? '暂停计时' : '开始专注';
  document.querySelectorAll('.focus-mode').forEach((btn) => {
    btn.classList.toggle('is-active', btn.getAttribute('data-mode') === state.mode);
  });
}

function setRunning(next) {
  state.running = Boolean(next);
  window.sparkSurface?.setKeepAlive(state.running, 'timer').catch(() => {});
  render();
  if (state.running) {
    pushSurfaces();
  } else {
    window.sparkSurface?.clearIsland().catch(() => {});
    window.sparkSurface?.clearSidebarWidget().catch(() => {});
  }
  return { running: state.running, mode: state.mode, remaining: fmt(state.left) };
}

function switchMode(mode, minutesOverride) {
  state.mode = mode === 'break' ? 'break' : 'work';
  const secs = minutesOverride ? Math.max(60, Math.round(Number(minutesOverride) * 60)) : DURATIONS[state.mode];
  state.total = secs;
  state.left = secs;
  setRunning(false);
}

function boot() {
  render();
  timer = setInterval(() => {
    if (!state.running) return;
    if (state.left <= 1) {
      const nextMode = state.mode === 'work' ? 'break' : 'work';
      window.sparkUI?.toast(
        nextMode === 'break' ? '本轮专注完成！休息 5 分钟吧' : '休息结束，准备下一轮专注',
        'success',
      );
      switchMode(nextMode);
      return;
    }
    state.left -= 1;
    render();
    pushSurfaces();
  }, 1000);

  document.getElementById('btn-toggle')?.addEventListener('click', () => setRunning(!state.running));
  document.getElementById('btn-reset')?.addEventListener('click', () => switchMode(state.mode));
  document.getElementById('btn-tile')?.addEventListener('click', () => {
    window.sparkSurface?.mountTile({ title: '番茄专注钟' }).catch(() => {});
  });
  document.querySelectorAll('.focus-mode').forEach((btn) => {
    btn.addEventListener('click', () => switchMode(btn.getAttribute('data-mode') || 'work'));
  });

  window.sparkAgentTools?.register({
    appId: 'builtin-flint-focus',
    observe: () => ({ mode: state.mode, running: state.running, remaining: fmt(state.left) }),
    tools: {
      'focus.start': (p) => {
        if (p?.minutes) switchMode('work', p.minutes);
        return setRunning(true);
      },
      'focus.pause': () => setRunning(false),
      'focus.toggle': () => setRunning(!state.running),
      'focus.reset': () => { switchMode(state.mode); return { reset: true, remaining: fmt(state.left) }; },
      'island.close': () => setRunning(false),
      'sidebar_widget.close': () => setRunning(false),
    },
  });
}

boot();
