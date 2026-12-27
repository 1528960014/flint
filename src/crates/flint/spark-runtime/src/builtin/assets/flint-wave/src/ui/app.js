/**
 * Flint Wave · 声学音乐台启动与状态组装。
 */
import { AMBIENT_TRACKS, buildFallbackPeaks } from './presets.js';
import { createAudioEngine } from './audio-engine.js';
import { renderSpectrumCanvas } from './visualizer.js';
import { extractCoverAccent } from './cover-color.js';
import { createSurfaceBridge } from './surfaces.js';
import { createStageRenderer } from './stage-render.js';
import { createWaveController } from './controller.js';
import { bindWaveEvents } from './controls.js';

const state = {
  surface: window.sparkSurface?.getSurface?.() || 'stage',
  playing: false,
  currentTrackId: AMBIENT_TRACKS[0].id,
  currentTime: 0,
  duration: 0,
  volume: 0.78,
  playMode: 'sequence',
  visualMode: 'bars',
  stageTab: 'wave',
  panelTab: 'library',
  libraryFilter: 'all',
  searchQuery: '',
  islandOn: true,
  sidebarOn: true,
  accent: AMBIENT_TRACKS[0].accent,
  accentSoft: AMBIENT_TRACKS[0].accent,
  accentGlow: AMBIENT_TRACKS[0].accent,
  folders: [],
  localTracks: [],
  streams: [],
  favorites: new Set(),
  playlists: [],
  selectedPlaylistId: null,
  ambience: { rain: 0, vinyl: 0, warm: 0, pad: 0 },
  ambienceSolo: false,
  lyrics: [],
  activeLyricIdx: -1,
  peaksById: new Map(),
  hoverRatio: null,
  lastSpectrum: { islandBars: [0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2], sidebarBars: [0.2, 0.2, 0.2, 0.2] },
};

let rafId = 0;
let bgTimer = null;
let animPhase = 0;
let prefSaveTimer = null;

const getAllTracks = () => [...state.localTracks, ...state.streams, ...AMBIENT_TRACKS];
const getTrackMap = () => new Map(getAllTracks().map((t) => [t.id, t]));
const getCurrentTrack = () => getTrackMap().get(state.currentTrackId) || AMBIENT_TRACKS[0];

function getFilteredTracks() {
  let list = getAllTracks();
  if (state.libraryFilter === 'favorites') list = list.filter((t) => state.favorites.has(t.id));
  else if (state.libraryFilter === 'ambient') list = AMBIENT_TRACKS.slice();
  else if (state.libraryFilter === 'streams') list = state.streams.slice();
  const q = state.searchQuery.trim().toLowerCase();
  return q ? list.filter((t) => `${t.title} ${t.artist} ${t.album || ''}`.toLowerCase().includes(q)) : list;
}

const getActiveQueue = () => {
  const filtered = getFilteredTracks();
  return filtered.length > 0 ? filtered : getAllTracks();
};

function scheduleSavePrefs() {
  if (prefSaveTimer) clearTimeout(prefSaveTimer);
  prefSaveTimer = setTimeout(() => {
    window.app?.call?.('wave.savePrefs', {
      prefs: {
        volume: state.volume,
        playMode: state.playMode,
        islandOn: state.islandOn,
        sidebarOn: state.sidebarOn,
        visualMode: state.visualMode,
        ambience: state.ambience,
        lastTrackId: state.currentTrackId,
      },
    }).catch(() => {});
  }, 450);
}

function applyAccentVars() {
  document.documentElement.style.setProperty('--wave-accent', state.accent);
  document.documentElement.style.setProperty('--wave-accent-soft', state.accentSoft);
  document.documentElement.style.setProperty('--wave-glow', state.accentGlow || state.accent);
}

const engine = createAudioEngine({
  onTimeUpdate: (cur, dur) => {
    state.currentTime = cur;
    if (dur > 0) {
      state.duration = dur;
      // 首次播放本地音频拿到真实解码时长后自动回填持久化，彻底消除列表 --:--
      const curTrack = state.localTracks.find((t) => t.id === state.currentTrackId);
      const rounded = Math.round(dur);
      if (curTrack && (!curTrack.duration || curTrack.duration <= 0) && rounded > 0) {
        curTrack.duration = rounded;
        window.app?.call?.('wave.updateDuration', { trackId: curTrack.id, duration: rounded }).catch(() => {});
        stageRenderer.renderSidePanel(false);
      }
    }
    stageRenderer.syncLyricsAndTime();
  },
  onEnded: () => {
    if (state.playMode === 'single') {
      engine.seekSeconds(0);
      engine.playMedia().catch(() => {});
    } else {
      void controller.stepTrack(1);
    }
  },
  onError: () => {
    window.sparkUI?.toast?.('当前曲目无法播放，请检查文件或链接', 'error');
    void controller.setPlaying(false);
  },
});

async function loadTrackExtras(track) {
  if (track.coverUrl) {
    const palette = await extractCoverAccent(track.coverUrl, '#7aa7e8');
    if (state.currentTrackId === track.id) {
      state.accent = palette.accent;
      state.accentSoft = palette.soft;
      state.accentGlow = palette.glow || palette.accent;
      applyAccentVars();
    }
  } else {
    state.accent = track.accent || '#7aa7e8';
    state.accentSoft = track.accent || '#7aa7e8';
    state.accentGlow = track.accent || '#7aa7e8';
    applyAccentVars();
  }

  if (!state.peaksById.has(track.id)) {
    if (track.peaksUrl) {
      fetch(track.peaksUrl)
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (data && Array.isArray(data.peaks)) {
            state.peaksById.set(track.id, data.peaks);
            stageRenderer.drawProgressWave();
          }
        })
        .catch(() => {});
    } else {
      state.peaksById.set(track.id, buildFallbackPeaks(track.id, 96));
    }
  }

  state.lyrics = [];
  state.activeLyricIdx = -1;
  if (track.kind === 'local' && track.hasLyrics && window.app?.call) {
    try {
      const res = await window.app.call('wave.getLyrics', { trackId: track.id });
      if (state.currentTrackId === track.id && Array.isArray(res?.lines)) state.lyrics = res.lines;
    } catch (_) {}
  }
  stageRenderer.syncLyricsAndTime();
  surfaceBridge.pushSurfaces(true);
}

async function selectTrack(trackId, autoplay = true) {
  const track = getTrackMap().get(trackId);
  if (!track) return { ok: false, error: 'Track not found' };
  state.currentTrackId = track.id;
  state.currentTime = 0;
  state.duration = track.duration || 0;
  state.ambienceSolo = false;

  const userHasAmbience = Object.values(state.ambience).some((v) => Number(v) > 0.01);
  if (track.kind === 'ambient') {
    engine.loadMediaUrl('');
    // 播放内置声景曲目不污染用户自定义叠混层 state.ambience
    const mix = userHasAmbience ? state.ambience : track.mix;
    engine.setAmbience(mix, { active: autoplay, chordSet: track.chordSet || 0 });
  } else {
    engine.loadMediaUrl(track.streamUrl || '');
    engine.setAmbience(state.ambience, { active: autoplay && userHasAmbience });
  }

  state.playing = Boolean(autoplay);
  if (state.playing && track.kind !== 'ambient') {
    await engine.playMedia().catch(() => { state.playing = false; });
  }
  window.sparkSurface?.setKeepAlive(state.playing || state.ambienceSolo, 'audio').catch(() => {});
  stageRenderer.renderNowPlaying();
  stageRenderer.renderSidePanel(true);
  scheduleSavePrefs();
  void loadTrackExtras(track);
  surfaceBridge.pushSurfaces(true);
  return { ok: true, track: track.title, playing: state.playing };
}

function restartRenderLoop() {
  if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  if (bgTimer) { clearInterval(bgTimer); bgTimer = null; }
  if (state.surface === 'background') {
    bgTimer = setInterval(() => {
      const audible = state.playing || state.ambienceSolo;
      if (!audible) return;
      state.lastSpectrum = engine.sampleSpectrum(true);
      surfaceBridge.pushSurfaces(false);
    }, 150);
    return;
  }
  const tick = () => {
    const audible = state.playing || state.ambienceSolo;
    animPhase += audible ? 0.048 : 0.012;
    const spec = engine.sampleSpectrum(audible);
    state.lastSpectrum = spec;
    const canvas = document.getElementById('wave-spectrum-canvas');
    if (canvas && state.stageTab === 'wave') {
      renderSpectrumCanvas(canvas, {
        bars: spec.bars,
        peaks: spec.peaks,
        accent: state.accent,
        accentSoft: state.accentSoft,
        mode: state.visualMode,
        phase: animPhase,
        playing: audible,
      });
    }
    if (audible) surfaceBridge.pushSurfaces(false);
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);
}

const controller = createWaveController({
  state, engine, getAllTracks, getTrackMap, getCurrentTrack, getActiveQueue, selectTrack,
  getStageRenderer: () => stageRenderer,
  getSurfaceBridge: () => surfaceBridge,
  scheduleSavePrefs,
  restartRenderLoop,
});

const surfaceBridge = createSurfaceBridge(controller);
const stageRenderer = createStageRenderer({
  state, controller, surfaceBridge, getAllTracks, getTrackMap, getCurrentTrack, getFilteredTracks, getActiveQueue,
});

function applySnapshot(snap) {
  if (!snap) return;
  state.folders = Array.isArray(snap.folders) ? snap.folders : [];
  state.localTracks = Array.isArray(snap.tracks) ? snap.tracks : [];
  state.streams = Array.isArray(snap.streams) ? snap.streams : [];
  state.favorites = new Set(Array.isArray(snap.favorites) ? snap.favorites : []);
  state.playlists = Array.isArray(snap.playlists) ? snap.playlists : [];
  if (snap.prefs) {
    if (typeof snap.prefs.volume === 'number') state.volume = engine.setVolume(snap.prefs.volume);
    if (snap.prefs.playMode) state.playMode = snap.prefs.playMode;
    if (typeof snap.prefs.islandOn === 'boolean') state.islandOn = snap.prefs.islandOn;
    if (typeof snap.prefs.sidebarOn === 'boolean') state.sidebarOn = snap.prefs.sidebarOn;
    if (snap.prefs.visualMode) state.visualMode = snap.prefs.visualMode;
    if (snap.prefs.ambience) state.ambience = { ...state.ambience, ...snap.prefs.ambience };
    if (snap.prefs.lastTrackId && getTrackMap().has(snap.prefs.lastTrackId)) {
      state.currentTrackId = snap.prefs.lastTrackId;
    }
  }
  stageRenderer.syncVolumeVisual();
  stageRenderer.renderNowPlaying();
  stageRenderer.renderSidePanel(true);
  void loadTrackExtras(getCurrentTrack());
}

async function boot() {
  applyAccentVars();
  bindWaveEvents({
    state, controller, applySnapshot, selectTrack, getCurrentTrack,
    renderNowPlaying: stageRenderer.renderNowPlaying,
    renderSidePanel: stageRenderer.renderSidePanel,
    syncVolumeVisual: stageRenderer.syncVolumeVisual,
    drawProgressWave: stageRenderer.drawProgressWave,
    scheduleSavePrefs,
  });
  surfaceBridge.registerAll();
  stageRenderer.renderNowPlaying();
  stageRenderer.renderSidePanel(true);
  restartRenderLoop();
  if (window.app?.call) {
    try { applySnapshot(await window.app.call('wave.init', {})); } catch (_) { void loadTrackExtras(getCurrentTrack()); }
  } else {
    void loadTrackExtras(getCurrentTrack());
  }
}

void boot();
