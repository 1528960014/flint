const TRACKS = [
  { id: 'tr-1', title: 'Midnight Mica (Lo-Fi)', artist: 'Flint Ambient Lab', accent: '#6da8ff', cover: 'linear-gradient(135deg,#2b4c9b,#6da8ff 52%,#171d36)', duration: 198, notes: [261.63, 329.63, 392.0, 493.88] },
  { id: 'tr-2', title: 'Amber Desk Rain', artist: 'Study Tape', accent: '#e4a85d', cover: 'linear-gradient(135deg,#7c421a,#e4a85d 55%,#241710)', duration: 224, notes: [220.0, 261.63, 329.63, 392.0] },
  { id: 'tr-3', title: 'Sage Morning Synth', artist: 'Spark Audio Engine', accent: '#57c79a', cover: 'linear-gradient(135deg,#165942,#57c79a 52%,#0d1f1b)', duration: 176, notes: [293.66, 349.23, 440.0, 523.25] },
];

const state = {
  idx: 0,
  playing: false,
  progress: 0.12,
  islandOn: true,
  sidebarOn: true,
  localTitle: null,
  localUrl: null,
  bars: [0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2],
};

let audioCtx = null;
let audioEl = null;
let synthTimer = null;
let tickTimer = null;
let phase = 0;

function currentTrack() {
  const base = TRACKS[state.idx] || TRACKS[0];
  if (state.localTitle) {
    return {
      ...base,
      title: state.localTitle,
      artist: '本地音频 · Background Audio',
      duration: audioEl && audioEl.duration ? Math.round(audioEl.duration) : 210,
    };
  }
  return base;
}

function fmtSec(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function playSoftChord() {
  if (!state.playing || state.localUrl) return;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const now = audioCtx.currentTime;
    const notes = currentTrack().notes;
    const freq = notes[Math.floor(Math.random() * notes.length)];
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.032, now + 0.15);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.3);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + 1.35);
  } catch (_e) {}
}

function syncAudio() {
  if (synthTimer) { clearInterval(synthTimer); synthTimer = null; }
  if (state.localUrl && audioEl) {
    if (state.playing) audioEl.play().catch(() => {});
    else audioEl.pause();
  } else if (state.playing) {
    playSoftChord();
    synthTimer = setInterval(playSoftChord, 1250);
  }
  window.sparkSurface?.setKeepAlive(state.playing, 'audio').catch(() => {});
}

function pushHostSurfaces(force = false) {
  const tr = currentTrack();
  const timeText = `${fmtSec(state.progress * tr.duration)} / ${fmtSec(tr.duration)}`;
  if (state.islandOn && (state.playing || force)) {
    window.sparkSurface?.updateIsland({
      title: tr.title,
      subtitle: tr.artist,
      accentHex: tr.accent,
      playing: state.playing,
      progress: state.progress,
      timeText,
      spectrum: state.bars,
      force,
      actions: [
        { id: 'wave.prev', label: '上一首', icon: 'prev' },
        { id: 'wave.toggle', label: state.playing ? '暂停' : '播放', icon: state.playing ? 'pause' : 'play', primary: true },
        { id: 'wave.next', label: '下一首', icon: 'next' },
      ],
    }).catch(() => {});
  } else if (!state.islandOn) {
    window.sparkSurface?.clearIsland().catch(() => {});
  }
  if (state.sidebarOn && (state.playing || force)) {
    window.sparkSurface?.updateSidebarWidget({
      title: tr.title,
      subtitle: tr.artist,
      accentHex: tr.accent,
      playing: state.playing,
      progress: state.progress,
      spectrum: state.bars.slice(0, 4),
      primaryAction: { id: 'wave.toggle', label: state.playing ? '暂停' : '播放', icon: state.playing ? 'pause' : 'play' },
    }).catch(() => {});
  } else if (!state.sidebarOn) {
    window.sparkSurface?.clearSidebarWidget().catch(() => {});
  }
}

function render() {
  const tr = currentTrack();
  const titleEl = document.getElementById('wave-title');
  const artistEl = document.getElementById('wave-artist');
  const coverEl = document.getElementById('wave-cover');
  const fillEl = document.getElementById('wave-progress-fill');
  const timeEl = document.getElementById('wave-time');
  const toggleBtn = document.getElementById('btn-toggle');
  const islandBtn = document.getElementById('btn-island');
  const sidebarBtn = document.getElementById('btn-sidebar');
  if (titleEl) titleEl.textContent = tr.title;
  if (artistEl) artistEl.textContent = tr.artist;
  if (coverEl) coverEl.style.background = tr.cover;
  if (fillEl) fillEl.style.width = `${(state.progress * 100).toFixed(1)}%`;
  if (timeEl) timeEl.textContent = `${fmtSec(state.progress * tr.duration)} / ${fmtSec(tr.duration)}`;
  if (toggleBtn) toggleBtn.textContent = state.playing ? '❚❚ 暂停' : '▶ 播放';
  if (islandBtn) islandBtn.textContent = `灵动岛: ${state.islandOn ? '开' : '关'}`;
  if (sidebarBtn) sidebarBtn.textContent = `侧栏条: ${state.sidebarOn ? '开' : '关'}`;

  const eqEl = document.getElementById('wave-eq');
  if (eqEl) {
    if (eqEl.children.length !== 8) {
      eqEl.innerHTML = Array.from({ length: 8 }, () => '<span></span>').join('');
    }
    Array.from(eqEl.children).forEach((bar, i) => {
      bar.style.height = `${Math.max(4, Math.round(state.bars[i] * 22))}px`;
    });
  }

  const listEl = document.getElementById('wave-tracks');
  if (listEl) {
    listEl.innerHTML = TRACKS.map((t, i) => `
      <button class="wave-track${!state.localTitle && i === state.idx ? ' is-active' : ''}" data-track-idx="${i}">
        <div>
          <div class="wave-track-name">${t.title}</div>
          <div class="wave-track-sub">${t.artist}</div>
        </div>
        <span class="sk-mono wave-track-sub">${fmtSec(t.duration)}</span>
      </button>
    `).join('');
  }
}

function setPlaying(next) {
  state.playing = Boolean(next);
  syncAudio();
  render();
  pushHostSurfaces(true);
  return { playing: state.playing, track: currentTrack().title };
}

function stepTrack(delta) {
  state.localTitle = null;
  state.localUrl = null;
  if (audioEl) audioEl.pause();
  state.idx = (state.idx + delta + TRACKS.length) % TRACKS.length;
  state.progress = 0.02;
  return setPlaying(true);
}

function boot() {
  render();
  tickTimer = setInterval(() => {
    phase += 0.3;
    if (state.playing) {
      if (state.localUrl && audioEl && audioEl.duration) {
        state.progress = audioEl.currentTime / audioEl.duration;
      } else {
        state.progress = (state.progress + 0.0015) % 1;
      }
      state.bars = state.bars.map((_, i) =>
        Math.max(0.18, Math.min(1, 0.35 + 0.45 * Math.sin(phase + i * 0.85) + Math.random() * 0.18)),
      );
      render();
      pushHostSurfaces(false);
    }
  }, 110);

  document.getElementById('btn-toggle')?.addEventListener('click', () => setPlaying(!state.playing));
  document.getElementById('btn-prev')?.addEventListener('click', () => stepTrack(-1));
  document.getElementById('btn-next')?.addEventListener('click', () => stepTrack(1));
  document.getElementById('btn-island')?.addEventListener('click', () => {
    state.islandOn = !state.islandOn;
    render();
    if (state.islandOn) {
      window.sparkSurface?.clearIsland().then(() => pushHostSurfaces(true)).catch(() => {});
    } else {
      pushHostSurfaces(true);
    }
  });
  document.getElementById('btn-sidebar')?.addEventListener('click', () => {
    state.sidebarOn = !state.sidebarOn;
    render();
    if (state.sidebarOn) {
      window.sparkSurface?.clearSidebarWidget().then(() => pushHostSurfaces(true)).catch(() => {});
    } else {
      pushHostSurfaces(true);
    }
  });
  document.getElementById('btn-tile')?.addEventListener('click', () => {
    window.sparkSurface?.mountTile({ title: 'Flint Wave' }).catch(() => {});
  });
  document.getElementById('audio-file')?.addEventListener('change', (ev) => {
    const file = ev.target?.files?.[0];
    if (!file) return;
    if (state.localUrl) URL.revokeObjectURL(state.localUrl);
    state.localUrl = URL.createObjectURL(file);
    state.localTitle = file.name.replace(/\.[^.]+$/, '');
    if (!audioEl) { audioEl = new Audio(); audioEl.loop = true; }
    audioEl.src = state.localUrl;
    setPlaying(true);
  });
  document.getElementById('wave-tracks')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-track-idx]');
    if (!btn) return;
    state.localTitle = null;
    state.localUrl = null;
    state.idx = Number(btn.getAttribute('data-track-idx')) || 0;
    state.progress = 0.02;
    setPlaying(true);
  });

  window.sparkSurface?.onAction((ev) => {
    if (ev.action === 'island.close') { state.islandOn = false; render(); }
    if (ev.action === 'sidebar_widget.close') { state.sidebarOn = false; render(); }
  });

  window.sparkAgentTools?.register({
    appId: 'builtin-flint-wave',
    observe: () => ({
      playing: state.playing,
      track: currentTrack().title,
      artist: currentTrack().artist,
      progress: Number(state.progress.toFixed(3)),
    }),
    tools: {
      'wave.play': () => setPlaying(true),
      'wave.pause': () => setPlaying(false),
      'wave.toggle': () => setPlaying(!state.playing),
      'wave.next': () => stepTrack(1),
      'wave.prev': () => stepTrack(-1),
    },
  });
}

boot();
