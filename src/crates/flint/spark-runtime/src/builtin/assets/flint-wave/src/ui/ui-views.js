/**
 * 右侧面板视图渲染：曲库、播放队列、自定义歌单、四轨声景混音台与在线流。
 */
import { fmtTime } from './surfaces.js';
import { tr } from './presets.js';

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function trackBadge(track) {
  if (track.kind === 'ambient') return '声景';
  if (track.kind === 'stream') return 'LIVE';
  return track.format || 'AUDIO';
}

function miniHeartSvg(filled) {
  return filled
    ? '<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="currentColor"><path d="M12 20.6c-.4 0-.8-.15-1.1-.42C5.4 15.3 2 12.2 2 8.4 2 5.3 4.4 3 7.5 3c1.8 0 3.5.85 4.5 2.2C13 3.85 14.7 3 16.5 3 19.6 3 22 5.3 22 8.4c0 3.8-3.4 6.9-8.9 11.78-.3.27-.7.42-1.1.42Z"/></svg>'
    : '<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M19.5 12.6 12 20l-7.5-7.4A5 5 0 1 1 12 6.01a5 5 0 1 1 7.5 6.59Z"/></svg>';
}

export function renderTrackListHtml(tracks, { currentId, isPlaying = false, favoritesSet, emptyText }) {
  if (!tracks || tracks.length === 0) {
    return `<div class="wave-empty">${esc(emptyText || '暂无曲目，点击上方导入本地目录或音频')}</div>`;
  }
  return tracks
    .map((t) => {
      const active = t.id === currentId;
      const fav = favoritesSet.has(t.id);
      const durText = t.duration > 0 ? fmtTime(t.duration) : (t.kind === 'local' ? '' : tr('liveStream'));
      const thumbImg = t.coverUrl
        ? `<img class="wave-row-cover-img" src="${esc(t.coverUrl)}" alt="" loading="lazy" />`
        : `<span class="wave-row-cover-placeholder" style="background:${esc(t.gradient || 'var(--wave-fallback-cover)')}"></span>`;
      const eqOverlay = active
        ? `<span class="wave-eq-overlay${isPlaying ? ' is-anim' : ''}" aria-hidden="true"><i></i><i></i><i></i></span>`
        : '';
      return `
        <div class="wave-track-row${active ? ' is-active' : ''}" data-play-id="${esc(t.id)}" role="button" tabindex="0">
          <div class="wave-row-cover">
            ${thumbImg}
            ${eqOverlay}
          </div>
          <div class="wave-row-meta">
            <div class="wave-row-title">${esc(t.title)}</div>
            <div class="wave-row-sub">${esc(t.artist)}${t.album ? ` · ${esc(t.album)}` : ''}</div>
          </div>
          <div class="wave-row-right">
            <span class="wave-row-badge">${esc(trackBadge(t))}</span>
            ${durText ? `<span class="wave-row-dur sk-mono">${esc(durText)}</span>` : ''}
            <button type="button" class="wave-icon-mini${fav ? ' is-fav' : ''}" data-fav-id="${esc(t.id)}" title="${fav ? '取消收藏' : '收藏'}" aria-label="收藏">
              ${miniHeartSvg(fav)}
            </button>
          </div>
        </div>
      `;
    })
    .join('');
}

export function renderLibraryPanel(state) {
  const filters = [
    { id: 'all', label: tr('allTracks'), count: state.allTracks.length },
    { id: 'favorites', label: tr('favorites'), count: state.favorites.size },
    { id: 'ambient', label: tr('soundscapes'), count: state.ambientCount },
    { id: 'streams', label: tr('streams'), count: state.streamCount },
  ];

  const chipsHtml = filters
    .map(
      (f) => `
      <button type="button" class="wave-chip${state.libraryFilter === f.id ? ' is-active' : ''}" data-lib-filter="${f.id}">
        <span>${esc(f.label)}</span><span class="wave-chip-num sk-mono">${f.count}</span>
      </button>
    `,
    )
    .join('');

  const foldersHtml = state.folders.length > 0
    ? `<div class="wave-folder-bar">
        ${state.folders
          .map((folder) => {
            const name = folder.split(/[/\\]/).filter(Boolean).pop() || folder;
            return `<span class="wave-folder-pill" title="${esc(folder)}">
              <span>${esc(name)}</span>
              <button type="button" class="wave-folder-rm" data-remove-folder="${esc(folder)}" aria-label="移除目录">×</button>
            </span>`;
          })
          .join('')}
      </div>`
    : '';

  const listHtml = renderTrackListHtml(state.filteredTracks, {
    currentId: state.currentTrackId,
    isPlaying: state.isPlaying,
    favoritesSet: state.favorites,
    emptyText: state.searchQuery ? '没有匹配的曲目' : '点击上方「音乐目录」或「导入音频」添加你的本地曲库',
  });

  return `
    <div class="wave-lib-head">
      <div class="wave-search-wrap">
        <svg class="wave-search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input type="search" id="wave-search" class="wave-search-input wave-search-input--with-icon" value="${esc(state.searchQuery)}" placeholder="${esc(tr('searchPlaceholder'))}" />
      </div>
      <div class="wave-chip-row">${chipsHtml}</div>
      ${foldersHtml}
    </div>
    <div class="wave-scroll-list">${listHtml}</div>
  `;
}

export function renderPlaylistsPanel(state) {
  const activePl = state.playlists.find((p) => p.id === state.selectedPlaylistId) || state.playlists[0] || null;
  const plChips = state.playlists
    .map(
      (pl) => `
      <div class="wave-pl-chip${activePl && pl.id === activePl.id ? ' is-active' : ''}">
        <button type="button" class="wave-pl-btn" data-select-pl="${esc(pl.id)}">
          ${esc(pl.name)} <span class="wave-chip-num sk-mono">${pl.trackIds.length}</span>
        </button>
        <button type="button" class="wave-folder-rm" data-delete-pl="${esc(pl.id)}" title="删除歌单" aria-label="删除歌单">×</button>
      </div>
    `,
    )
    .join('');

  const tracks = activePl
    ? activePl.trackIds.map((id) => state.trackMap.get(id)).filter(Boolean)
    : [];

  return `
    <div class="wave-lib-head">
      <form id="wave-pl-form" class="wave-inline-form">
        <input type="text" id="wave-pl-name" class="wave-search-input" placeholder="新建歌单名称（自动收录当前曲目）…" maxlength="40" />
        <button type="submit" class="wave-pill-btn wave-pill-btn--accent">新建</button>
      </form>
      <div class="wave-chip-row">${plChips || '<span class="wave-muted-hint">还没有自定义歌单，也可以直接让助理帮你组歌单</span>'}</div>
    </div>
    <div class="wave-scroll-list">
      ${renderTrackListHtml(tracks, {
        currentId: state.currentTrackId,
        isPlaying: state.isPlaying,
        favoritesSet: state.favorites,
        emptyText: activePl ? '这个歌单暂时为空' : '新建歌单或收藏曲目后会展示在这里',
      })}
    </div>
  `;
}

export function renderAmbiencePanel(state) {
  const tracks = [
    { key: 'rain', name: '窗外细雨', desc: '柔和带通粉红雨幕' },
    { key: 'vinyl', name: '黑胶暖噪', desc: '模拟胶片底噪与微爆音' },
    { key: 'warm', name: '深度棕噪', desc: '低频包裹，隔绝环境杂音' },
    { key: 'pad', name: '深夜和声', desc: '柔和 Lo-Fi 爵士和弦进行' },
  ];
  const presets = [
    { id: 'focus', label: '专注工作' },
    { id: 'rainy', label: '雨夜听歌' },
    { id: 'midnight', label: '深夜写稿' },
    { id: 'off', label: '全部关闭' },
  ];

  return `
    <div class="wave-ambience-wrap">
      <div class="wave-ambience-head">
        <p class="wave-muted-hint">${esc(tr('ambienceHint'))}</p>
        <div class="wave-chip-row">
          ${presets.map((p) => `<button type="button" class="wave-chip" data-amb-preset="${p.id}">${p.label}</button>`).join('')}
        </div>
      </div>
      <div class="wave-fader-list">
        ${tracks
          .map((item) => {
            const val = Math.round((state.ambience[item.key] || 0) * 100);
            return `
              <div class="wave-fader-card${val > 0 ? ' is-active' : ''}">
                <div class="wave-fader-top">
                  <div>
                    <div class="wave-row-title">${item.name}</div>
                    <div class="wave-row-sub">${item.desc}</div>
                  </div>
                  <span class="wave-fader-val sk-mono">${val}%</span>
                </div>
                <input type="range" class="wave-range" style="--range-pct:${val}%" min="0" max="100" value="${val}" data-amb-key="${item.key}" aria-label="${item.name}" />
              </div>
            `;
          })
          .join('')}
      </div>
      <form id="wave-stream-form" class="wave-stream-box">
        <div class="wave-row-title">添加在线电台 / 音频流</div>
        <div class="wave-stream-fields">
          <input type="text" id="wave-stream-title" class="wave-search-input" placeholder="名称（如：Lofi Girl / 播客单集）" maxlength="60" />
          <input type="url" id="wave-stream-url" class="wave-search-input" placeholder="https://… 音频直链 (.mp3 / .m3u8 / stream)" />
          <button type="submit" class="wave-pill-btn wave-pill-btn--accent">添加并播放</button>
        </div>
      </form>
    </div>
  `;
}
