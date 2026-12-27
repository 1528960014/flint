/**
 * 播放控制与 AI Agent 操作逻辑（播放/切歌/跳转/歌单/声景/检索）。
 * 严格隔离「内置声景曲目配乐」与「用户自定义叠混层」，避免声景串味与暂停态误报。
 */
import { AMBIENT_TRACKS, AMBIENCE_PRESETS } from './presets.js';

function hasLevel(mix) {
  return Boolean(mix) && Object.values(mix).some((v) => Number(v) > 0.01);
}

function syncAmbienceFadersInPlace(ambience) {
  const host = document.getElementById('wave-panel-body');
  if (!host) return false;
  const sliders = host.querySelectorAll('[data-amb-key]');
  if (sliders.length === 0) return false;
  sliders.forEach((input) => {
    const key = input.getAttribute('data-amb-key');
    const pct = Math.round((ambience[key] || 0) * 100);
    if (document.activeElement !== input) input.value = String(pct);
    const label = input.closest('.wave-fader-card')?.querySelector('.wave-fader-val');
    if (label) label.textContent = `${pct}%`;
  });
  return true;
}

export function createWaveController({
  state,
  engine,
  getAllTracks,
  getTrackMap,
  getCurrentTrack,
  getActiveQueue,
  selectTrack,
  getStageRenderer,
  getSurfaceBridge,
  scheduleSavePrefs,
  restartRenderLoop,
}) {
  function syncKeepAlive() {
    const audible = state.playing || state.ambienceSolo;
    window.sparkSurface?.setKeepAlive(audible, 'audio').catch(() => {});
  }

  return {
    getProjection() {
      const t = getCurrentTrack();
      const soloMode = !state.playing && state.ambienceSolo;
      return {
        title: soloMode ? '氛围声景 · Ambience' : t.title,
        artist: soloMode ? 'Flint Acoustic Mixer' : t.artist,
        album: soloMode ? '' : (t.album || ''),
        coverUrl: soloMode ? '' : (t.coverUrl || ''),
        lyricLine: soloMode ? '' : (state.activeLyricIdx >= 0 ? state.lyrics[state.activeLyricIdx]?.text || '' : ''),
        accent: state.accent,
        playing: state.playing || state.ambienceSolo,
        currentTime: soloMode ? 0 : state.currentTime,
        duration: soloMode ? 0 : (state.duration || t.duration || 0),
        islandOn: state.islandOn,
        sidebarOn: state.sidebarOn,
        islandBars: state.lastSpectrum.islandBars,
        sidebarBars: state.lastSpectrum.sidebarBars,
      };
    },
    getAgentState() {
      const t = getCurrentTrack();
      return {
        playing: state.playing,
        ambienceSolo: state.ambienceSolo,
        trackId: t.id,
        title: t.title,
        artist: t.artist,
        album: t.album || '',
        kind: t.kind,
        currentTime: Math.round(state.currentTime),
        duration: Math.round(state.duration || t.duration || 0),
        lyricLine: state.activeLyricIdx >= 0 ? state.lyrics[state.activeLyricIdx]?.text || '' : '',
        volume: Number(state.volume.toFixed(2)),
        playMode: state.playMode,
        ambience: { ...state.ambience },
        librarySummary: {
          localCount: state.localTracks.length,
          streamCount: state.streams.length,
          ambientCount: AMBIENT_TRACKS.length,
          favoritesCount: state.favorites.size,
          playlists: state.playlists.map((p) => ({ id: p.id, name: p.name, count: p.trackIds.length })),
        },
      };
    },
    async setPlaying(next) {
      const t = getCurrentTrack();
      state.playing = Boolean(next);
      if (state.playing) state.ambienceSolo = false;
      if (t.kind === 'ambient') {
        const mix = hasLevel(state.ambience) ? state.ambience : t.mix;
        engine.setAmbience(mix, { active: state.playing, chordSet: t.chordSet || 0 });
      } else {
        if (state.playing) {
          if (!engine.audioEl.getAttribute('src') && t.streamUrl) engine.loadMediaUrl(t.streamUrl);
          await engine.playMedia().catch(() => { state.playing = false; });
        } else {
          engine.pauseMedia();
          state.ambienceSolo = false;
        }
        engine.setAmbience(state.ambience, { active: state.playing && hasLevel(state.ambience) });
      }
      syncKeepAlive();
      getStageRenderer().renderNowPlaying();
      getStageRenderer().renderSidePanel(false);
      getSurfaceBridge().pushSurfaces(true);
      return { playing: state.playing, title: t.title };
    },
    togglePlay() {
      if (!state.playing && state.ambienceSolo) {
        state.ambienceSolo = false;
        engine.setAmbienceActive(false);
        syncKeepAlive();
        getStageRenderer().renderNowPlaying();
        getStageRenderer().renderSidePanel(false);
        getSurfaceBridge().pushSurfaces(true);
        return { playing: false, ambienceSolo: false };
      }
      return this.setPlaying(!state.playing);
    },
    stepTrack(delta) {
      const queue = getActiveQueue();
      if (queue.length === 0) return { ok: false };
      let idx = queue.findIndex((t) => t.id === state.currentTrackId);
      if (state.playMode === 'shuffle' && queue.length > 1) {
        let nextIdx = idx;
        while (nextIdx === idx) nextIdx = Math.floor(Math.random() * queue.length);
        idx = nextIdx;
      } else {
        idx = (idx + delta + queue.length) % queue.length;
      }
      return selectTrack(queue[idx].id, true);
    },
    seek({ seconds, ratio } = {}) {
      const dur = state.duration || getCurrentTrack().duration || 0;
      const raw = typeof seconds === 'number' ? seconds : (typeof ratio === 'number' ? ratio * dur : 0);
      state.currentTime = engine.seekSeconds(raw);
      getStageRenderer().syncLyricsAndTime();
      getSurfaceBridge().pushSurfaces(true);
      return { currentTime: Math.round(state.currentTime), duration: Math.round(dur) };
    },
    setVolume(vol) {
      if (typeof vol !== 'number' || !Number.isFinite(vol)) return { volume: state.volume };
      state.volume = engine.setVolume(vol);
      getStageRenderer().syncVolumeVisual?.();
      scheduleSavePrefs();
      return { volume: Number(state.volume.toFixed(2)) };
    },
    setPlayMode(mode) {
      const valid = ['sequence', 'shuffle', 'single'];
      state.playMode = valid.includes(mode)
        ? mode
        : valid[(valid.indexOf(state.playMode) + 1) % valid.length];
      getStageRenderer().renderNowPlaying();
      scheduleSavePrefs();
      return { playMode: state.playMode };
    },
    searchLibrary(query) {
      const q = String(query || '').trim().toLowerCase();
      const matches = getAllTracks()
        .filter((t) => !q || `${t.title} ${t.artist} ${t.album || ''}`.toLowerCase().includes(q))
        .slice(0, 20)
        .map((t) => ({ id: t.id, title: t.title, artist: t.artist, kind: t.kind, duration: t.duration }));
      return { query: q, total: matches.length, tracks: matches };
    },
    async playQuery({ query, trackId } = {}) {
      if (trackId && getTrackMap().has(trackId)) return selectTrack(trackId, true);
      const res = this.searchLibrary(query);
      return res.tracks.length > 0
        ? selectTrack(res.tracks[0].id, true)
        : { ok: false, error: `未找到与「${query || ''}」匹配的曲目` };
    },
    async createPlaylist({ name, trackIds, query, autoplay } = {}) {
      let ids = Array.isArray(trackIds) ? trackIds : [];
      if (ids.length === 0 && query) ids = this.searchLibrary(query).tracks.map((t) => t.id);
      if (ids.length === 0) ids = [state.currentTrackId];
      const res = await window.app.call('wave.savePlaylist', { name: name || '精选歌单', trackIds: ids });
      if (Array.isArray(res?.playlists)) {
        state.playlists = res.playlists;
        state.selectedPlaylistId = res.playlist?.id || state.selectedPlaylistId;
        getStageRenderer().renderSidePanel(true);
      }
      if (autoplay && ids[0]) await selectTrack(ids[0], true);
      return { ok: true, playlist: res?.playlist };
    },
    applyAmbience(params = {}, { skipPanelRerender = false } = {}) {
      const hasExplicit =
        Boolean(params.preset)
        || params.rain !== undefined
        || params.vinyl !== undefined
        || params.warm !== undefined
        || params.pad !== undefined;
      // 全局搜索命令无参触发时，默认切到专注雨声预设，确保命令一按即响
      const presetKey = params.preset || (!hasExplicit && !hasLevel(state.ambience) ? 'focus' : null);
      const nextMix = presetKey && AMBIENCE_PRESETS[presetKey]
        ? { ...AMBIENCE_PRESETS[presetKey] }
        : {
            rain: params.rain ?? state.ambience.rain,
            vinyl: params.vinyl ?? state.ambience.vinyl,
            warm: params.warm ?? state.ambience.warm,
            pad: params.pad ?? state.ambience.pad,
          };
      const anyOn = hasLevel(nextMix);
      const curTrack = getCurrentTrack();
      state.ambience = engine.setAmbience(nextMix, { active: anyOn });
      if (curTrack.kind === 'ambient') {
        state.playing = anyOn;
        state.ambienceSolo = false;
      } else {
        // 正常歌曲暂停时开声景，走独立声景模式而不虚假标歌曲正在播放
        state.ambienceSolo = !state.playing && anyOn;
      }
      syncKeepAlive();
      getStageRenderer().renderNowPlaying();
      if (!skipPanelRerender && !syncAmbienceFadersInPlace(state.ambience)) {
        getStageRenderer().renderSidePanel(true);
      }
      scheduleSavePrefs();
      getSurfaceBridge().pushSurfaces(true);
      return { ambience: { ...state.ambience }, playing: state.playing, ambienceSolo: state.ambienceSolo };
    },
    setSurfaceToggle(kind, enabled) {
      if (kind === 'island') state.islandOn = Boolean(enabled);
      if (kind === 'sidebar') state.sidebarOn = Boolean(enabled);
      getStageRenderer().renderNowPlaying();
      scheduleSavePrefs();
      getSurfaceBridge().pushSurfaces(true);
    },
    onHostSurfaceChange(surface) {
      state.surface = surface || 'stage';
      restartRenderLoop();
      getStageRenderer().renderNowPlaying();
    },
  };
}
