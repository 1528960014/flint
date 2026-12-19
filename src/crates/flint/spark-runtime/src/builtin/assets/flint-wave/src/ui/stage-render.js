/**
 * 主舞台播放区、时间/歌词同步与右侧面板视图更新器。
 */
import { AMBIENT_TRACKS, buildFallbackPeaks, tr } from './presets.js';
import { renderWaveProgressCanvas } from './visualizer.js';
import { findActiveLyricIndex, renderLyricsPanel } from './lyrics.js';
import { fmtTime } from './surfaces.js';
import {
  renderAmbiencePanel,
  renderLibraryPanel,
  renderPlaylistsPanel,
  renderTrackListHtml,
} from './ui-views.js';

export function createStageRenderer({
  state,
  controller,
  surfaceBridge,
  getAllTracks,
  getTrackMap,
  getCurrentTrack,
  getFilteredTracks,
  getActiveQueue,
}) {
  let lastRenderedPanelKey = '';

  function drawProgressWave() {
    const canvas = document.getElementById('wave-progress-canvas');
    if (!canvas || state.surface === 'background') return;
    const t = getCurrentTrack();
    const dur = state.duration || t.duration || 0;
    const progress = dur > 0 ? Math.max(0, Math.min(1, state.currentTime / dur)) : (state.playing ? 1 : 0);
    const peaks = state.peaksById.get(t.id) || buildFallbackPeaks(t.id, 96);
    const mutedColor = getComputedStyle(document.documentElement).getPropertyValue('--spark-border').trim();
    renderWaveProgressCanvas(canvas, {
      peaks,
      progress,
      hoverRatio: state.hoverRatio,
      accent: state.accent,
      mutedColor,
    });
  }

  function syncLyricsAndTime() {
    const t = getCurrentTrack();
    const dur = state.duration || t.duration || 0;
    const curEl = document.getElementById('wave-time-cur');
    const totEl = document.getElementById('wave-time-total');
    if (curEl) curEl.textContent = fmtTime(state.currentTime);
    if (totEl) totEl.textContent = dur > 0 ? fmtTime(dur) : tr('liveStream');

    const idx = findActiveLyricIndex(state.lyrics, state.currentTime);
    const changed = idx !== state.activeLyricIdx;
    state.activeLyricIdx = idx;
    const lineEl = document.getElementById('wave-tile-lyric');
    if (lineEl) lineEl.textContent = (idx >= 0 ? state.lyrics[idx]?.text : '') || t.artist;
    if (state.stageTab === 'lyrics') {
      renderLyricsPanel(document.getElementById('wave-lyrics-box'), {
        lines: state.lyrics,
        activeIdx: idx,
        onSeek: (sec) => controller.seek({ seconds: sec }),
      });
    }
    drawProgressWave();
    if (changed) surfaceBridge.pushSurfaces(false);
  }

  function renderNowPlaying() {
    const t = getCurrentTrack();
    const coverBox = document.getElementById('wave-cover-box');
    const titleEl = document.getElementById('wave-title');
    const artistEl = document.getElementById('wave-artist');
    const fmtEl = document.getElementById('wave-format-tag');
    const toggleBtn = document.getElementById('btn-toggle');
    const favBtn = document.getElementById('btn-fav');
    const modeBtn = document.getElementById('btn-mode');
    const islandBtn = document.getElementById('btn-island');
    const sidebarBtn = document.getElementById('btn-sidebar');
    const visualBtn = document.getElementById('btn-visual-mode');
    const wavePane = document.getElementById('wave-viz-pane');
    const lyricsPane = document.getElementById('wave-lyrics-box');

    if (titleEl) titleEl.textContent = t.title;
    if (artistEl) artistEl.textContent = t.album ? `${t.artist} · ${t.album}` : t.artist;
    if (fmtEl) fmtEl.textContent = t.format || 'AUDIO';
    if (coverBox) {
      coverBox.classList.toggle('is-playing', state.playing || state.ambienceSolo);
      if (t.coverUrl) {
        if (coverBox.dataset.coverSrc !== t.coverUrl) {
          coverBox.dataset.coverSrc = t.coverUrl;
          coverBox.style.background = '';
          coverBox.textContent = '';
          const img = document.createElement('img');
          img.src = t.coverUrl;
          img.alt = '';
          img.className = 'wave-cover-img';
          coverBox.appendChild(img);
        }
      } else {
        coverBox.dataset.coverSrc = '';
        coverBox.innerHTML = '<span class="wave-cover-disc" aria-hidden="true"></span>';
        coverBox.style.background = t.gradient || 'var(--wave-fallback-cover)';
      }
    }
    if (toggleBtn) {
      const isAudible = state.playing || state.ambienceSolo;
      toggleBtn.innerHTML = isAudible
        ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1.4"/><rect x="14" y="5" width="4" height="14" rx="1.4"/></svg>'
        : '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><polygon points="7 4.5 20 12 7 19.5"/></svg>';
      toggleBtn.title = isAudible ? '暂停 (Space)' : '播放 (Space)';
    }
    if (favBtn) {
      const isFav = state.favorites.has(t.id);
      favBtn.classList.toggle('is-fav', isFav);
      favBtn.textContent = isFav ? '♥' : '♡';
    }
    if (modeBtn) modeBtn.textContent = ({ sequence: '顺序', shuffle: '随机', single: '单曲' })[state.playMode] || '顺序';
    if (islandBtn) islandBtn.classList.toggle('is-on', state.islandOn);
    if (sidebarBtn) sidebarBtn.classList.toggle('is-on', state.sidebarOn);
    if (visualBtn) visualBtn.textContent = state.visualMode === 'bars' ? '声波柱' : '丝带纹';

    document.querySelectorAll('[data-stage-tab]').forEach((el) => {
      el.classList.toggle('is-active', el.getAttribute('data-stage-tab') === state.stageTab);
    });
    if (wavePane) wavePane.hidden = state.stageTab !== 'wave';
    if (lyricsPane) lyricsPane.hidden = state.stageTab !== 'lyrics';
    if (state.stageTab === 'lyrics') {
      renderLyricsPanel(lyricsPane, {
        lines: state.lyrics,
        activeIdx: state.activeLyricIdx,
        onSeek: (sec) => controller.seek({ seconds: sec }),
      });
    }
    drawProgressWave();
  }

  function renderSidePanel(force = false) {
    const host = document.getElementById('wave-panel-body');
    if (!host) return;
    document.querySelectorAll('[data-panel-tab]').forEach((el) => {
      el.classList.toggle('is-active', el.getAttribute('data-panel-tab') === state.panelTab);
    });
    const panelKey = `${state.panelTab}:${state.libraryFilter}:${state.searchQuery}:${state.currentTrackId}:${state.localTracks.length}:${state.streams.length}:${state.favorites.size}:${state.playlists.length}:${state.selectedPlaylistId}`;
    if (!force && panelKey === lastRenderedPanelKey) return;
    lastRenderedPanelKey = panelKey;

    const focusSearch = document.activeElement?.id === 'wave-search';
    const selStart = focusSearch ? document.activeElement.selectionStart : null;
    const viewState = {
      allTracks: getAllTracks(),
      filteredTracks: getFilteredTracks(),
      trackMap: getTrackMap(),
      currentTrackId: state.currentTrackId,
      favorites: state.favorites,
      folders: state.folders,
      playlists: state.playlists,
      selectedPlaylistId: state.selectedPlaylistId,
      libraryFilter: state.libraryFilter,
      searchQuery: state.searchQuery,
      ambientCount: AMBIENT_TRACKS.length,
      streamCount: state.streams.length,
      ambience: state.ambience,
    };

    if (state.panelTab === 'library') host.innerHTML = renderLibraryPanel(viewState);
    else if (state.panelTab === 'queue') {
      host.innerHTML = `<div class="wave-scroll-list">${renderTrackListHtml(getActiveQueue(), {
        currentId: state.currentTrackId,
        favoritesSet: state.favorites,
        emptyText: '播放队列为空',
      })}</div>`;
    } else if (state.panelTab === 'playlists') host.innerHTML = renderPlaylistsPanel(viewState);
    else host.innerHTML = renderAmbiencePanel(viewState);

    if (focusSearch) {
      const input = document.getElementById('wave-search');
      if (input) {
        input.focus();
        if (typeof selStart === 'number') input.setSelectionRange(selStart, selStart);
      }
    }
  }

  return { drawProgressWave, syncLyricsAndTime, renderNowPlaying, renderSidePanel };
}
