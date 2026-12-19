/**
 * Flint Wave 内置氛围声景曲目、混音预设与三语文案。
 */
export const AMBIENT_TRACKS = [
  {
    id: 'amb-midnight-rain',
    kind: 'ambient',
    title: '雨夜暖胶 · Midnight Vinyl',
    artist: 'Flint Acoustic Lab',
    album: '声景原创 · Soundscape',
    duration: 0,
    format: 'SYNTH',
    accent: '#7aa7e8',
    gradient: 'linear-gradient(145deg, #1b2844 0%, #3a5b92 52%, #131826 100%)',
    mix: { rain: 0.42, vinyl: 0.3, warm: 0.16, pad: 0.56 },
    chordSet: 0,
  },
  {
    id: 'amb-amber-desk',
    kind: 'ambient',
    title: '深夜书桌 · Amber Study',
    artist: 'Flint Acoustic Lab',
    album: '声景原创 · Soundscape',
    duration: 0,
    format: 'SYNTH',
    accent: '#d6a063',
    gradient: 'linear-gradient(145deg, #4b2d18 0%, #9b6434 55%, #1d1511 100%)',
    mix: { rain: 0.18, vinyl: 0.45, warm: 0.25, pad: 0.62 },
    chordSet: 1,
  },
  {
    id: 'amb-sage-mist',
    kind: 'ambient',
    title: '晨雾专注 · Sage Mist',
    artist: 'Flint Acoustic Lab',
    album: '声景原创 · Soundscape',
    duration: 0,
    format: 'SYNTH',
    accent: '#62b895',
    gradient: 'linear-gradient(145deg, #14392c 0%, #347861 52%, #0f1b18 100%)',
    mix: { rain: 0.32, vinyl: 0.08, warm: 0.52, pad: 0.34 },
    chordSet: 2,
  },
];

export const AMBIENCE_PRESETS = {
  focus: { rain: 0.28, vinyl: 0.14, warm: 0.36, pad: 0.26 },
  rainy: { rain: 0.68, vinyl: 0.22, warm: 0.15, pad: 0.34 },
  midnight: { rain: 0.36, vinyl: 0.38, warm: 0.18, pad: 0.58 },
  off: { rain: 0, vinyl: 0, warm: 0, pad: 0 },
};

export const CHORD_BANKS = [
  // Cmaj9 -> Am9 -> Fmaj7 -> G6
  [
    [130.81, 196.0, 246.94, 293.66, 329.63],
    [110.0, 164.81, 246.94, 261.63, 329.63],
    [87.31, 174.61, 220.0, 261.63, 329.63],
    [98.0, 196.0, 246.94, 293.66, 329.63],
  ],
  // Dm9 -> G13 -> Cmaj9 -> A7sus4
  [
    [146.83, 220.0, 261.63, 329.63, 349.23],
    [98.0, 174.61, 246.94, 293.66, 329.63],
    [130.81, 196.0, 246.94, 293.66, 329.63],
    [110.0, 164.81, 220.0, 293.66, 329.63],
  ],
  // Ebmaj7 -> Cm9 -> Abmaj7 -> Bb6
  [
    [155.56, 233.08, 293.66, 349.23, 392.0],
    [130.81, 196.0, 233.08, 293.66, 349.23],
    [103.83, 155.56, 207.65, 246.94, 311.13],
    [116.54, 174.61, 233.08, 293.66, 349.23],
  ],
];

export function buildFallbackPeaks(seedStr, count = 96) {
  let h = 2166136261;
  const s = String(seedStr || 'wave');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const t = i / count;
    const wave = 0.5 + 0.28 * Math.sin(t * Math.PI * 5 + (h & 7))
      + 0.16 * Math.sin(t * Math.PI * 13 + ((h >> 3) & 15));
    const jitter = (((Math.imul(h + i * 37, 2654435761) >>> 24) & 255) / 255 - 0.5) * 0.18;
    out[i] = Number(Math.max(0.16, Math.min(0.96, wave + jitter)).toFixed(3));
  }
  return out;
}

export const I18N = {
  addFolder: { 'zh-CN': '添加音乐目录', 'en-US': 'Add Folder', 'zh-TW': '加入音樂目錄' },
  addFiles: { 'zh-CN': '导入音频', 'en-US': 'Import Audio', 'zh-TW': '匯入音訊' },
  addStream: { 'zh-CN': '在线流', 'en-US': 'Stream URL', 'zh-TW': '線上串流' },
  searchPlaceholder: { 'zh-CN': '搜索歌名、歌手、专辑…', 'en-US': 'Search tracks, artists…', 'zh-TW': '搜尋歌名、歌手、專輯…' },
  tabLibrary: { 'zh-CN': '曲库', 'en-US': 'Library', 'zh-TW': '曲庫' },
  tabQueue: { 'zh-CN': '队列', 'en-US': 'Queue', 'zh-TW': '佇列' },
  tabAmbience: { 'zh-CN': '声景', 'en-US': 'Ambience', 'zh-TW': '聲景' },
  tabPlaylists: { 'zh-CN': '歌单', 'en-US': 'Playlists', 'zh-TW': '歌單' },
  viewWave: { 'zh-CN': '声波', 'en-US': 'Wave', 'zh-TW': '聲波' },
  viewLyrics: { 'zh-CN': '歌词', 'en-US': 'Lyrics', 'zh-TW': '歌詞' },
  islandLabel: { 'zh-CN': '灵动岛', 'en-US': 'Island', 'zh-TW': '靈動島' },
  sidebarLabel: { 'zh-CN': '侧栏条', 'en-US': 'Sidebar', 'zh-TW': '側欄條' },
  tileLabel: { 'zh-CN': '分屏', 'en-US': 'Tile', 'zh-TW': '分屏' },
  stageLabel: { 'zh-CN': '主舞台', 'en-US': 'Stage', 'zh-TW': '主舞台' },
  noLyrics: { 'zh-CN': '暂无同名 .lrc 歌词，放入音频同目录自动加载', 'en-US': 'No matching .lrc file found alongside audio', 'zh-TW': '暫無同名 .lrc 歌詞，放入音訊同目錄自動載入' },
  ambienceHint: { 'zh-CN': '可独立播放，或在听歌时作为背景声景叠混', 'en-US': 'Play standalone or layer gently beneath your music', 'zh-TW': '可獨立播放，或在聽歌時作為背景聲景疊混' },
  liveStream: { 'zh-CN': '持续流', 'en-US': 'LIVE', 'zh-TW': '持續串流' },
  allTracks: { 'zh-CN': '全部曲目', 'en-US': 'All Tracks', 'zh-TW': '全部曲目' },
  favorites: { 'zh-CN': '红心收藏', 'en-US': 'Favorites', 'zh-TW': '紅心收藏' },
  soundscapes: { 'zh-CN': '原创声景', 'en-US': 'Soundscapes', 'zh-TW': '原創聲景' },
  streams: { 'zh-CN': '在线流', 'en-US': 'Streams', 'zh-TW': '線上串流' },
};

export function tr(key) {
  const table = I18N[key];
  if (!table) return key;
  if (window.app && typeof window.app.t === 'function') {
    return window.app.t(table, table['zh-CN']);
  }
  return table['zh-CN'];
}
