/**
 * 事件绑定与 DOM 交互委托（播控、静音、目录扫描、波形进度拖拽、右侧抽屉与快捷键）。
 */
import { tr } from './presets.js';
import { fmtTime } from './surfaces.js';

const VISUAL_CYCLE = ['bars', 'ribbon', 'minimal'];

export function bindWaveEvents({
  state,
  controller,
  applySnapshot,
  selectTrack,
  getCurrentTrack,
  renderNowPlaying,
  renderSidePanel,
  syncVolumeVisual,
  drawProgressWave,
  scheduleSavePrefs,
}) {
  let lastNonZeroVol = state.volume > 0.01 ? state.volume : 0.78;

  const toggleMute = () => {
    if (state.volume > 0.001) {
      lastNonZeroVol = state.volume;
      controller.setVolume(0);
    } else {
      controller.setVolume(lastNonZeroVol || 0.78);
    }
    syncVolumeVisual();
  };

  document.getElementById('btn-toggle')?.addEventListener('click', () => void controller.togglePlay());
  document.getElementById('btn-prev')?.addEventListener('click', () => void controller.stepTrack(-1));
  document.getElementById('btn-next')?.addEventListener('click', () => void controller.stepTrack(1));
  document.getElementById('btn-mode')?.addEventListener('click', () => controller.setPlayMode());
  document.getElementById('btn-mute')?.addEventListener('click', toggleMute);

  document.getElementById('btn-visual-mode')?.addEventListener('click', () => {
    const idx = VISUAL_CYCLE.indexOf(state.visualMode);
    state.visualMode = VISUAL_CYCLE[(idx + 1) % VISUAL_CYCLE.length];
    renderNowPlaying();
    scheduleSavePrefs();
  });

  document.getElementById('btn-fav')?.addEventListener('click', async () => {
    const res = await window.app?.call?.('wave.toggleFavorite', { trackId: state.currentTrackId }).catch(() => null);
    if (Array.isArray(res?.favorites)) {
      state.favorites = new Set(res.favorites);
    } else if (state.favorites.has(state.currentTrackId)) {
      state.favorites.delete(state.currentTrackId);
    } else {
      state.favorites.add(state.currentTrackId);
    }
    renderNowPlaying();
    renderSidePanel(true);
  });

  document.getElementById('btn-island')?.addEventListener('click', () => {
    controller.setSurfaceToggle('island', !state.islandOn);
  });
  document.getElementById('btn-sidebar')?.addEventListener('click', () => {
    controller.setSurfaceToggle('sidebar', !state.sidebarOn);
  });
  document.getElementById('btn-tile')?.addEventListener('click', () => {
    window.sparkSurface?.mountTile({ title: 'Flint Wave' }).catch(() => {});
  });
  document.getElementById('btn-stage')?.addEventListener('click', () => {
    window.sparkSurface?.openStage().catch(() => {});
  });
  document.getElementById('wave-volume')?.addEventListener('input', (ev) => {
    const vol = Number(ev.target.value) / 100;
    if (vol > 0.01) lastNonZeroVol = vol;
    controller.setVolume(vol);
    syncVolumeVisual();
  });

  document.getElementById('btn-add-folder')?.addEventListener('click', async () => {
    try {
      const picked = await window.app?.dialog?.open?.({ directory: true, multiple: true, title: tr('addFolder') });
      const folders = Array.isArray(picked) ? picked : picked ? [picked] : [];
      if (folders.length === 0) return;
      const snap = await window.app.call('wave.scanFolders', { folders });
      applySnapshot(snap);
      window.sparkUI?.toast?.(`已扫描曲库：共 ${snap.tracks?.length || 0} 首本地曲目`);
    } catch (err) {
      window.sparkUI?.toast?.(err?.message || '扫描目录失败', 'error');
    }
  });

  document.getElementById('btn-add-files')?.addEventListener('click', async () => {
    try {
      const picked = await window.app?.dialog?.open?.({
        multiple: true,
        title: tr('addFiles'),
        filters: [{ name: 'Audio', extensions: ['mp3', 'flac', 'm4a', 'wav', 'ogg', 'opus', 'aac'] }],
      });
      const files = Array.isArray(picked) ? picked : picked ? [picked] : [];
      if (files.length === 0) return;
      const snap = await window.app.call('wave.addFiles', { files });
      applySnapshot(snap);
      if (snap.tracks?.length > 0 && getCurrentTrack().kind === 'ambient') {
        void selectTrack(snap.tracks[0].id, true);
      }
      window.sparkUI?.toast?.(`已导入 ${snap.stats?.added ?? files.length} 首音频`);
    } catch (err) {
      window.sparkUI?.toast?.(err?.message || '导入音频失败', 'error');
    }
  });

  document.querySelectorAll('[data-stage-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.stageTab = btn.getAttribute('data-stage-tab') || 'wave';
      renderNowPlaying();
    });
  });

  document.querySelectorAll('[data-panel-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.panelTab = btn.getAttribute('data-panel-tab') || 'library';
      renderSidePanel(true);
    });
  });

  bindProgressScrub({ state, controller, getCurrentTrack, drawProgressWave });
  bindPanelDelegation({ state, controller, applySnapshot, selectTrack, renderNowPlaying, renderSidePanel });

  window.addEventListener('keydown', (ev) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (ev.code === 'Space') {
      ev.preventDefault();
      void controller.togglePlay();
    } else if (ev.code === 'KeyM') {
      ev.preventDefault();
      toggleMute();
    } else if (ev.code === 'ArrowRight' && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      void controller.stepTrack(1);
    } else if (ev.code === 'ArrowLeft' && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      void controller.stepTrack(-1);
    } else if (ev.code === 'ArrowRight' && !ev.altKey) {
      const dur = state.duration || getCurrentTrack().duration || 0;
      if (dur > 0) {
        ev.preventDefault();
        controller.seek({ seconds: Math.min(dur, state.currentTime + 5) });
      }
    } else if (ev.code === 'ArrowLeft' && !ev.altKey) {
      const dur = state.duration || getCurrentTrack().duration || 0;
      if (dur > 0) {
        ev.preventDefault();
        controller.seek({ seconds: Math.max(0, state.currentTime - 5) });
      }
    }
  });
}

function bindProgressScrub({ state, controller, getCurrentTrack, drawProgressWave }) {
  const progWrap = document.getElementById('wave-progress-wrap');
  const tipEl = document.getElementById('wave-hover-tip');
  if (!progWrap) return;
  let dragging = false;
  const calcRatio = (ev) => {
    const rect = progWrap.getBoundingClientRect();
    return Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
  };
  progWrap.addEventListener('pointerdown', (ev) => {
    dragging = true;
    progWrap.setPointerCapture?.(ev.pointerId);
    const r = calcRatio(ev);
    state.hoverRatio = r;
    controller.seek({ ratio: r });
  });
  progWrap.addEventListener('pointermove', (ev) => {
    const r = calcRatio(ev);
    state.hoverRatio = r;
    if (dragging) controller.seek({ ratio: r });
    if (tipEl) {
      const dur = state.duration || getCurrentTrack().duration || 0;
      tipEl.textContent = dur > 0 ? fmtTime(r * dur) : tr('liveStream');
      tipEl.style.left = `${(r * 100).toFixed(1)}%`;
      tipEl.hidden = false;
    }
    drawProgressWave();
  });
  const endDrag = () => {
    dragging = false;
    state.hoverRatio = null;
    if (tipEl) tipEl.hidden = true;
    drawProgressWave();
  };
  progWrap.addEventListener('pointerup', endDrag);
  progWrap.addEventListener('pointerleave', endDrag);
}

function bindPanelDelegation({ state, controller, applySnapshot, selectTrack, renderNowPlaying, renderSidePanel }) {
  const panelHost = document.getElementById('wave-panel-body');
  if (!panelHost) return;

  panelHost.addEventListener('click', async (ev) => {
    const favBtn = ev.target.closest('[data-fav-id]');
    if (favBtn) {
      ev.stopPropagation();
      const id = favBtn.getAttribute('data-fav-id');
      const res = await window.app?.call?.('wave.toggleFavorite', { trackId: id }).catch(() => null);
      if (Array.isArray(res?.favorites)) state.favorites = new Set(res.favorites);
      renderNowPlaying();
      renderSidePanel(true);
      return;
    }
    const rmFolder = ev.target.closest('[data-remove-folder]');
    if (rmFolder) {
      const snap = await window.app.call('wave.removeFolder', { folder: rmFolder.getAttribute('data-remove-folder') });
      applySnapshot(snap);
      return;
    }
    const filterBtn = ev.target.closest('[data-lib-filter]');
    if (filterBtn) {
      state.libraryFilter = filterBtn.getAttribute('data-lib-filter') || 'all';
      renderSidePanel(true);
      return;
    }
    const selPl = ev.target.closest('[data-select-pl]');
    if (selPl) {
      state.selectedPlaylistId = selPl.getAttribute('data-select-pl');
      renderSidePanel(true);
      return;
    }
    const delPl = ev.target.closest('[data-delete-pl]');
    if (delPl) {
      const res = await window.app.call('wave.deletePlaylist', { id: delPl.getAttribute('data-delete-pl') });
      if (Array.isArray(res?.playlists)) state.playlists = res.playlists;
      renderSidePanel(true);
      return;
    }
    const presetBtn = ev.target.closest('[data-amb-preset]');
    if (presetBtn) {
      controller.applyAmbience({ preset: presetBtn.getAttribute('data-amb-preset') });
      return;
    }
    const row = ev.target.closest('[data-play-id]');
    if (row) void selectTrack(row.getAttribute('data-play-id'), true);
  });

  panelHost.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    const row = ev.target.closest('[data-play-id]');
    if (row && ev.target === row) {
      ev.preventDefault();
      void selectTrack(row.getAttribute('data-play-id'), true);
    }
  });

  panelHost.addEventListener('input', (ev) => {
    if (ev.target.id === 'wave-search') {
      state.searchQuery = ev.target.value || '';
      renderSidePanel(true);
      return;
    }
    const ambKey = ev.target.getAttribute('data-amb-key');
    if (ambKey) {
      const pct = Number(ev.target.value);
      const val = pct / 100;
      ev.target.style.setProperty('--range-pct', `${pct}%`);
      // 拖动时跳过重绘侧栏 innerHTML，防止滑块节点被销毁中断拖动手势
      controller.applyAmbience({ [ambKey]: val }, { skipPanelRerender: true });
      const card = ev.target.closest('.wave-fader-card');
      if (card) {
        card.classList.toggle('is-active', pct > 0);
        const label = card.querySelector('.wave-fader-val');
        if (label) label.textContent = `${Math.round(pct)}%`;
      }
    }
  });

  panelHost.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (ev.target.id === 'wave-pl-form') {
      const input = document.getElementById('wave-pl-name');
      const name = input?.value?.trim();
      if (!name) return;
      await controller.createPlaylist({ name, trackIds: [state.currentTrackId] });
      if (input) input.value = '';
    } else if (ev.target.id === 'wave-stream-form') {
      const title = document.getElementById('wave-stream-title')?.value?.trim();
      const url = document.getElementById('wave-stream-url')?.value?.trim();
      if (!url) return;
      try {
        const snap = await window.app.call('wave.addStream', { title, url });
        applySnapshot(snap);
        if (snap.track?.id) void selectTrack(snap.track.id, true);
        window.sparkUI?.toast?.('在线音频流已添加');
      } catch (err) {
        window.sparkUI?.toast?.(err?.message || '流链接无效', 'error');
      }
    }
  });
}
