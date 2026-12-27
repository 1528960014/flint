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

const MODE_META = {
  sequence: {
    label: '顺序播放',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>',
  },
  shuffle: {
    label: '随机播放',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5"/><path d="M4 20 21 3"/><path d="M21 16v5h-5"/><path d="M15 15l6 6"/><path d="M4 4l5 5"/></svg>',
  },
  single: {
    label: '单曲循环',
    svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/><path d="M11 10h1v4"/></svg>',
  },
};

const VISUAL_LABELS = {
  bars: '精细微柱',
  ribbon: '丝带声纹',
  minimal: '极简纯境',
};

function heartSvg(filled) {
  return filled
    ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M12 20.6c-.4 0-.8-.15-1.1-.42C5.4 15.3 2 12.2 2 8.4 2 5.3 4.4 3 7.5 3c1.8 0 3.5.85 4.5 2.2C13 3.85 14.7 3 16.5 3 19.6 3 22 5.3 22 8.4c0 3.8-3.4 6.9-8.9 11.78-.3.27-.7.42-1.1.42Z"/></svg>'
    : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M19.5 12.6 12 20l-7.5-7.4A5 5 0 1 1 12 6.01a5 5 0 1 1 7.5 6.59Z"/></svg>';
}

function volumeSvg(vol) {
  if (vol <= 0.001) {
    return '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/></svg>';
  }
  if (vol < 0.48) {
    return '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/></svg>';
  }
  return '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.8 5.5a9.5 9.5 0 0 1 0 13"/></svg>';
}

function syncCoverElement(el, track) {
  if (!el) return;
  if (track.coverUrl) {
    if (el.dataset.coverSrc !== track.coverUrl) {
      el.dataset.coverSrc = track.coverUrl;
      el.style.background = '';
      el.textContent = '';
      const img = document.createElement('img');
      img.src = track.coverUrl;
      img.alt = '';
      img.className = 'wave-cover-img';
      el.appendChild(img);
    }
  } else {
    el.dataset.coverSrc = '';
    el.innerHTML = '<span class="wave-cover-disc" aria-hidden="true"></span>';
    el.style.background = track.gradient || 'var(--wave-fallback-cover)';
  }
}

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

  function syncVolumeVisual() {
    const slider = document.getElementById('wave-volume');
    const muteBtn = document.getElementById('btn-mute');
    const pct = Math.round(Math.max(0, Math.min(1, state.volume)) * 100);
    if (slider) {
      if (document.activeElement !== slider) slider.value = String(pct);
      slider.style.setProperty('--range-pct', `${pct}%`);
    }
    if (muteBtn) {
      muteBtn.innerHTML = volumeSvg(state.volume);
      muteBtn.classList.toggle('is-muted', state.volume <= 0.001);
      muteBtn.title = state.volume <= 0.001 ? '取消静音 (M)' : `静音 (M · ${pct}%)`;
    }
  }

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
      accentSoft: state.accentSoft,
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
    const isAudible = state.playing || state.ambienceSolo;
    const subtitle = t.album ? `${t.artist} · ${t.album}` : t.artist;

    const shell = document.getElementById('wave-shell');
    const turntable = document.getElementById('wave-turntable');
    const coverBox = document.getElementById('wave-cover-box');
    const lyricsCover = document.getElementById('wave-lyrics-cover');
    const titleEl = document.getElementById('wave-title');
    const artistEl = document.getElementById('wave-artist');
    const lyricsTitle = document.getElementById('wave-lyrics-title');
    const lyricsArtist = document.getElementById('wave-lyrics-artist');
    const fmtEl = document.getElementById('wave-format-tag');
    const toggleBtn = document.getElementById('btn-toggle');
    const favBtn = document.getElementById('btn-fav');
    const modeBtn = document.getElementById('btn-mode');
    const islandBtn = document.getElementById('btn-island');
    const sidebarBtn = document.getElementById('btn-sidebar');
    const visualBtn = document.getElementById('btn-visual-mode');
    const wavePane = document.getElementById('wave-viz-pane');
    const lyricsPane = document.getElementById('wave-lyrics-pane');

    if (shell) shell.classList.toggle('is-playing', isAudible);
    if (turntable) turntable.classList.toggle('is-playing', isAudible);
    if (coverBox) coverBox.classList.toggle('is-playing', isAudible);
    syncCoverElement(coverBox, t);
    syncCoverElement(lyricsCover, t);

    if (titleEl) titleEl.textContent = t.title;
    if (artistEl) artistEl.textContent = subtitle;
    if (lyricsTitle) lyricsTitle.textContent = t.title;
    if (lyricsArtist) lyricsArtist.textContent = subtitle;
    if (fmtEl) fmtEl.textContent = t.format || 'AUDIO';

    if (toggleBtn) {
      toggleBtn.innerHTML = isAudible
        ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4.8" width="4.2" height="14.4" rx="1.6"/><rect x="13.8" y="4.8" width="4.2" height="14.4" rx="1.6"/></svg>'
        : '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.2a1.2 1.2 0 0 1 1.8-1l10.6 6.8a1.2 1.2 0 0 1 0 2L9.8 19.8A1.2 1.2 0 0 1 8 18.8V5.2Z"/></svg>';
      toggleBtn.title = isAudible ? '暂停 (Space)' : '播放 (Space)';
      toggleBtn.setAttribute('aria-label', isAudible ? '暂停' : '播放');
    }
    if (favBtn) {
      const isFav = state.favorites.has(t.id);
      favBtn.classList.toggle('is-fav', isFav);
      favBtn.innerHTML = heartSvg(isFav);
      favBtn.title = isFav ? '取消收藏' : '红心收藏';
    }
    if (modeBtn) {
      const meta = MODE_META[state.playMode] || MODE_META.sequence;
      modeBtn.innerHTML = meta.svg;
      modeBtn.title = meta.label;
      modeBtn.setAttribute('aria-label', meta.label);
      modeBtn.classList.toggle('is-active-mode', state.playMode !== 'sequence');
    }
    if (islandBtn) islandBtn.classList.toggle('is-on', state.islandOn);
    if (sidebarBtn) sidebarBtn.classList.toggle('is-on', state.sidebarOn);
    if (visualBtn) {
      visualBtn.textContent = VISUAL_LABELS[state.visualMode] || VISUAL_LABELS.bars;
      visualBtn.hidden = state.stageTab !== 'wave';
    }

    document.querySelectorAll('[data-stage-tab]').forEach((el) => {
      el.classList.toggle('is-active', el.getAttribute('data-stage-tab') === state.stageTab);
    });
    if (wavePane) wavePane.hidden = state.stageTab !== 'wave';
    if (lyricsPane) lyricsPane.hidden = state.stageTab !== 'lyrics';
    if (state.stageTab === 'lyrics') {
      renderLyricsPanel(document.getElementById('wave-lyrics-box'), {
        lines: state.lyrics,
        activeIdx: state.activeLyricIdx,
        onSeek: (sec) => controller.seek({ seconds: sec }),
      });
    }
    syncVolumeVisual();
    drawProgressWave();
  }

  function renderSidePanel(force = false) {
    const host = document.getElementById('wave-panel-body');
    if (!host) return;
    document.querySelectorAll('[data-panel-tab]').forEach((el) => {
      el.classList.toggle('is-active', el.getAttribute('data-panel-tab') === state.panelTab);
    });
    const curTrack = getCurrentTrack();
    const isAudible = state.playing || state.ambienceSolo;
    const panelKey = `${state.panelTab}:${state.libraryFilter}:${state.searchQuery}:${state.currentTrackId}:${isAudible}:${curTrack.duration || 0}:${state.localTracks.length}:${state.streams.length}:${state.favorites.size}:${state.playlists.length}:${state.selectedPlaylistId}`;
    if (!force && panelKey === lastRenderedPanelKey) return;
    lastRenderedPanelKey = panelKey;

    const focusSearch = document.activeElement?.id === 'wave-search';
    const selStart = focusSearch ? document.activeElement.selectionStart : null;
    const viewState = {
      allTracks: getAllTracks(),
      filteredTracks: getFilteredTracks(),
      trackMap: getTrackMap(),
      currentTrackId: state.currentTrackId,
      isPlaying: isAudible,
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
        isPlaying: isAudible,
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

  return { drawProgressWave, syncLyricsAndTime, syncVolumeVisual, renderNowPlaying, renderSidePanel };
}
