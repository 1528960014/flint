/**
 * Spark 3.0 多表面投影（灵动岛 / 侧栏条）、系统媒体键（MediaSession）与 AI Agent Tools 注册。
 */
export function fmtTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function createSurfaceBridge(controller) {
  let lastPushAt = 0;

  function pushSurfaces(force = false) {
    const now = Date.now();
    if (!force && now - lastPushAt < 100) return;
    lastPushAt = now;

    const snap = controller.getProjection();
    const hasDuration = snap.duration > 0;
    const progress = hasDuration ? Math.max(0, Math.min(1, snap.currentTime / snap.duration)) : undefined;
    const timeText = hasDuration ? `${fmtTime(snap.currentTime)} / ${fmtTime(snap.duration)}` : 'LIVE';

    if (snap.islandOn && (snap.playing || force)) {
      window.sparkSurface?.updateIsland({
        title: snap.title,
        subtitle: snap.artist,
        lyricLine: snap.lyricLine || '',
        coverUrl: snap.coverUrl || '',
        accentHex: snap.accent,
        playing: snap.playing,
        progress,
        timeText,
        spectrum: snap.islandBars,
        force,
        actions: [
          { id: 'wave.prev', label: '上一首', icon: 'prev' },
          { id: 'wave.toggle', label: snap.playing ? '暂停' : '播放', icon: snap.playing ? 'pause' : 'play', primary: true },
          { id: 'wave.next', label: '下一首', icon: 'next' },
        ],
      }).catch(() => {});
    } else if (!snap.islandOn) {
      window.sparkSurface?.clearIsland().catch(() => {});
    }

    if (snap.sidebarOn && (snap.playing || force)) {
      window.sparkSurface?.updateSidebarWidget({
        title: snap.title,
        subtitle: snap.artist,
        lyricLine: snap.lyricLine || '',
        coverUrl: snap.coverUrl || '',
        accentHex: snap.accent,
        playing: snap.playing,
        progress,
        spectrum: snap.sidebarBars,
        primaryAction: {
          id: 'wave.toggle',
          label: snap.playing ? '暂停' : '播放',
          icon: snap.playing ? 'pause' : 'play',
        },
      }).catch(() => {});
    } else if (!snap.sidebarOn) {
      window.sparkSurface?.clearSidebarWidget().catch(() => {});
    }

    syncMediaSession(snap);
  }

  function syncMediaSession(snap) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      const ms = navigator.mediaSession;
      if (typeof MediaMetadata !== 'undefined') {
        ms.metadata = new MediaMetadata({
          title: snap.title || 'Flint Wave',
          artist: snap.artist || 'Flint Acoustic Lab',
          album: snap.album || '',
          artwork: snap.coverUrl ? [{ src: snap.coverUrl, sizes: '256x256' }] : [],
        });
      }
      ms.playbackState = snap.playing ? 'playing' : 'paused';
      if (snap.duration > 0 && typeof ms.setPositionState === 'function') {
        ms.setPositionState({
          duration: snap.duration,
          playbackRate: 1,
          position: Math.min(snap.duration, Math.max(0, snap.currentTime || 0)),
        });
      }
    } catch (_) {}
  }

  function bindMediaSessionHandlers() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const bind = (action, fn) => {
      try { ms.setActionHandler(action, fn); } catch (_) {}
    };
    bind('play', () => controller.setPlaying(true));
    bind('pause', () => controller.setPlaying(false));
    bind('previoustrack', () => controller.stepTrack(-1));
    bind('nexttrack', () => controller.stepTrack(1));
    bind('seekto', (details) => {
      if (details && typeof details.seekTime === 'number') {
        controller.seek({ seconds: details.seekTime });
      }
    });
  }

  function registerAll() {
    bindMediaSessionHandlers();

    window.sparkSurface?.onAction((ev) => {
      if (!ev || !ev.action) return;
      if (ev.action === 'island.close') controller.setSurfaceToggle('island', false);
      if (ev.action === 'sidebar_widget.close') controller.setSurfaceToggle('sidebar', false);
    });

    window.sparkSurface?.onSurfaceChange?.((surface) => {
      controller.onHostSurfaceChange(surface);
    });

    window.sparkAgentTools?.register({
      appId: 'builtin-flint-wave',
      observe: () => controller.getAgentState(),
      tools: {
        'wave.getState': () => controller.getAgentState(),
        'wave.play': () => controller.setPlaying(true),
        'wave.pause': () => controller.setPlaying(false),
        'wave.toggle': () => controller.togglePlay(),
        'wave.next': () => controller.stepTrack(1),
        'wave.prev': () => controller.stepTrack(-1),
        'wave.seek': (params) => controller.seek(params || {}),
        'wave.setVolume': (params) => controller.setVolume(params?.volume),
        'wave.setPlayMode': (params) => controller.setPlayMode(params?.mode),
        'wave.search': (params) => controller.searchLibrary(params?.query),
        'wave.playQuery': (params) => controller.playQuery(params || {}),
        'wave.createPlaylist': (params) => controller.createPlaylist(params || {}),
        'wave.setAmbience': (params) => controller.applyAmbience(params || {}),
      },
    });
  }

  return { registerAll, pushSurfaces };
}
