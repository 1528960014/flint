// Auto-generated from src/ui/*.js by build.mjs — do not edit directly.
// --- presets.js ---
/**
 * Flint Wave 内置氛围声景曲目、混音预设与三语文案。
 */
const AMBIENT_TRACKS = [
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

const AMBIENCE_PRESETS = {
  focus: { rain: 0.28, vinyl: 0.14, warm: 0.36, pad: 0.26 },
  rainy: { rain: 0.68, vinyl: 0.22, warm: 0.15, pad: 0.34 },
  midnight: { rain: 0.36, vinyl: 0.38, warm: 0.18, pad: 0.58 },
  off: { rain: 0, vinyl: 0, warm: 0, pad: 0 },
};

const CHORD_BANKS = [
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

function buildFallbackPeaks(seedStr, count = 96) {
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

const I18N = {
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

function tr(key) {
  const table = I18N[key];
  if (!table) return key;
  if (window.app && typeof window.app.t === 'function') {
    return window.app.t(table, table['zh-CN']);
  }
  return table['zh-CN'];
}

// --- cover-color.js ---
/**
 * 从专辑封面提取低饱和、克制高级的主色调，自动约束明度以适配暗/亮双主题。
 */

function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rn: h = (gn - bn) / d + (gn < bn ? 6 : 0); break;
      case gn: h = (bn - rn) / d + 2; break;
      default: h = (rn - gn) / d + 4; break;
    }
    h /= 6;
  }
  return [h, s, l];
}

function hslToHex(h, s, l) {
  const hue2rgb = (p, q, t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  let r, g, b;
  if (s === 0) {
    r = g = b = l;
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }
  const toHex = (x) => Math.round(x * 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function extractCoverAccent(coverUrl, fallbackHex = '#6da8ff') {
  return new Promise((resolve) => {
    if (!coverUrl) {
      resolve({ accent: fallbackHex, soft: fallbackHex });
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 24;
        canvas.height = 24;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve({ accent: fallbackHex, soft: fallbackHex });
          return;
        }
        ctx.drawImage(img, 0, 0, 24, 24);
        const data = ctx.getImageData(0, 0, 24, 24).data;
        let bestScore = -1;
        let bestHsl = [0.6, 0.45, 0.6];
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 180) continue;
          const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
          if (l < 0.14 || l > 0.88) continue;
          const score = s * (1 - Math.abs(l - 0.52));
          if (score > bestScore) {
            bestScore = score;
            bestHsl = [h, s, l];
          }
        }
        // 约束饱和度在 0.34~0.64 之间，拒绝刺眼廉价荧光色
        const clampedS = Math.max(0.32, Math.min(0.64, bestHsl[1] || 0.45));
        const accent = hslToHex(bestHsl[0], clampedS, 0.62);
        const soft = hslToHex((bestHsl[0] + 0.05) % 1, clampedS * 0.82, 0.72);
        resolve({ accent, soft });
      } catch (_) {
        resolve({ accent: fallbackHex, soft: fallbackHex });
      }
    };
    img.onerror = () => resolve({ accent: fallbackHex, soft: fallbackHex });
    img.src = coverUrl;
  });
}

// --- spectrum-math.js ---
/**
 * Apple Music 风格频谱声学数学引擎（纯函数，可直接单测）：
 * 人耳对数频段映射 + 粉红斜率补偿 + 动态 AGC + 双时间常数物理阻尼与峰值缓落。
 */
const SPECTRUM_BARS = 48;

function buildLogBandTable(fftSize, sampleRate, barCount = SPECTRUM_BARS) {
  const binCount = fftSize >> 1;
  const minFreq = 42;
  const maxFreq = Math.min(15500, sampleRate * 0.46);
  const logMin = Math.log10(minFreq);
  const logMax = Math.log10(maxFreq);
  const bands = [];
  for (let i = 0; i < barCount; i++) {
    const f0 = Math.pow(10, logMin + ((logMax - logMin) * i) / barCount);
    const f1 = Math.pow(10, logMin + ((logMax - logMin) * (i + 1)) / barCount);
    const b0 = Math.max(1, Math.floor((f0 / sampleRate) * fftSize));
    const b1 = Math.min(binCount - 1, Math.max(b0, Math.ceil((f1 / sampleRate) * fftSize)));
    const tilt = 0.72 + (i / Math.max(1, barCount - 1)) * 0.68;
    bands.push({ b0, b1, tilt });
  }
  return bands;
}

function computeAppleSpectrum(freqBytes, bands, smoothState, agcRef) {
  const count = bands.length;
  const raw = new Float32Array(count);
  let frameMax = 0;
  for (let i = 0; i < count; i++) {
    const { b0, b1, tilt } = bands[i];
    let sum = 0;
    let peak = 0;
    for (let b = b0; b <= b1; b++) {
      const v = (freqBytes[b] || 0) / 255;
      sum += v;
      if (v > peak) peak = v;
    }
    const avg = sum / Math.max(1, b1 - b0 + 1);
    const weighted = (avg * 0.62 + peak * 0.38) * tilt;
    raw[i] = weighted;
    if (weighted > frameMax) frameMax = weighted;
  }

  const targetRef = Math.max(0.32, frameMax);
  agcRef.value =
    targetRef > agcRef.value
      ? agcRef.value + (targetRef - agcRef.value) * 0.26
      : agcRef.value + (targetRef - agcRef.value) * 0.035;
  const norm = Math.max(0.32, agcRef.value);

  for (let i = 0; i < count; i++) {
    const prev = raw[Math.max(0, i - 1)];
    const next = raw[Math.min(count - 1, i + 1)];
    const spatial = (prev * 0.18 + raw[i] * 0.64 + next * 0.18) / norm;
    const shaped = Math.pow(Math.max(0, Math.min(1, spatial)), 0.86);
    const cur = smoothState.bars[i] || 0;
    const alpha = shaped > cur ? 0.46 : 0.15;
    smoothState.bars[i] = Math.max(0.05, Math.min(1, cur + (shaped - cur) * alpha));

    const prevPeak = smoothState.peaks[i] || 0;
    smoothState.peaks[i] =
      smoothState.bars[i] >= prevPeak
        ? smoothState.bars[i]
        : Math.max(smoothState.bars[i], prevPeak - 0.018);
  }
  return smoothState.bars;
}

function downsampleBars(bars, targetCount) {
  const out = new Array(targetCount);
  const step = bars.length / targetCount;
  for (let i = 0; i < targetCount; i++) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    let sum = 0;
    for (let j = start; j < end; j++) sum += bars[j] || 0;
    out[i] = Number(Math.max(0.12, Math.min(1, sum / (end - start))).toFixed(3));
  }
  return out;
}

// --- audio-engine.js ---
/**
 * 统一声学音频引擎：
 * - HTML5 <audio> 与 4 轨 WebAudio 氛围声景共用主总线
 * - 零空源误报错、零音量双倍衰减、挂起态零和弦堆积爆音
 */


function createNoiseBuffer(ctx, kind) {
  const len = ctx.sampleRate * 4;
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const out = buf.getChannelData(ch);
    let b0 = 0, b1 = 0, b2 = 0, last = 0;
    for (let i = 0; i < len; i++) {
      const white = Math.random() * 2 - 1;
      if (kind === 'pink') {
        b0 = 0.997 * b0 + white * 0.029;
        b1 = 0.985 * b1 + white * 0.032;
        b2 = 0.95 * b2 + white * 0.048;
        out[i] = (b0 + b1 + b2 + white * 0.02) * 0.85;
      } else if (kind === 'brown') {
        last = (last + 0.02 * white) / 1.02;
        out[i] = last * 3.1;
      } else {
        const crackle = Math.random() > 0.99945 ? (Math.random() * 2 - 1) * 0.55 : 0;
        b0 = 0.992 * b0 + white * 0.015;
        out[i] = b0 * 0.45 + crackle;
      }
    }
  }
  return buf;
}

function createAudioEngine({ onTimeUpdate, onEnded, onError }) {
  let ctx = null;
  let analyser = null;
  let masterGain = null;
  let mediaGain = null;
  let ambienceBus = null;
  let mediaAttached = false;
  let freqData = null;
  let bands = null;

  const audioEl = new Audio();
  audioEl.crossOrigin = 'anonymous';
  audioEl.preload = 'metadata';

  const smoothState = {
    bars: new Float32Array(SPECTRUM_BARS).fill(0.08),
    peaks: new Float32Array(SPECTRUM_BARS).fill(0.08),
  };
  const agcRef = { value: 0.48 };

  let masterVolume = 0.78;
  let ambienceLevels = { rain: 0, vinyl: 0, warm: 0, pad: 0 };
  let ambienceActive = false;
  let chordBankIndex = 0;
  let chordStep = 0;
  let padTimer = null;
  let trackNodes = null;

  audioEl.addEventListener('timeupdate', () => {
    if (typeof onTimeUpdate === 'function') {
      onTimeUpdate(audioEl.currentTime || 0, Number.isFinite(audioEl.duration) ? audioEl.duration : 0);
    }
  });
  audioEl.addEventListener('ended', () => {
    if (typeof onEnded === 'function') onEnded();
  });
  audioEl.addEventListener('error', () => {
    // 清空媒体源或无 src 时不触发误报错（防止切回内置声景时掐断播放）
    if (!audioEl.getAttribute('src')) return;
    if (typeof onError === 'function') onError(audioEl.error?.message || '音频加载失败');
  });

  function applyGainState() {
    if (masterGain && ctx) {
      masterGain.gain.setTargetAtTime(masterVolume, ctx.currentTime, 0.04);
    }
    audioEl.volume = mediaAttached ? 1 : masterVolume;
  }

  function ensureContext() {
    if (ctx) {
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    masterGain = ctx.createGain();
    masterGain.gain.value = masterVolume;

    mediaGain = ctx.createGain();
    mediaGain.gain.value = 1;

    ambienceBus = ctx.createGain();
    ambienceBus.gain.value = 0.9;

    analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.7;
    freqData = new Uint8Array(analyser.frequencyBinCount);
    bands = buildLogBandTable(analyser.fftSize, ctx.sampleRate, SPECTRUM_BARS);

    mediaGain.connect(masterGain);
    ambienceBus.connect(masterGain);
    masterGain.connect(analyser);
    analyser.connect(ctx.destination);

    try {
      const source = ctx.createMediaElementSource(audioEl);
      source.connect(mediaGain);
      mediaAttached = true;
      audioEl.volume = 1; // 交由 masterGain 统一控量，消除双倍衰减
    } catch (_) {
      mediaAttached = false;
      audioEl.volume = masterVolume;
    }

    initAmbienceLoops();
    return ctx;
  }

  function makeLoopNoise(kind, filterType, freq, q) {
    const src = ctx.createBufferSource();
    src.buffer = createNoiseBuffer(ctx, kind);
    src.loop = true;
    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.value = freq;
    if (q) filter.Q.value = q;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    src.connect(filter);
    filter.connect(gain);
    gain.connect(ambienceBus);
    src.start();
    return { src, gain };
  }

  function initAmbienceLoops() {
    if (!ctx || trackNodes) return;
    const rain = makeLoopNoise('pink', 'bandpass', 1150, 0.55);
    const vinyl = makeLoopNoise('vinyl', 'highpass', 320, 0.7);
    const warm = makeLoopNoise('brown', 'lowpass', 420, 0.7);
    const padGain = ctx.createGain();
    padGain.gain.value = 0;
    const padFilter = ctx.createBiquadFilter();
    padFilter.type = 'lowpass';
    padFilter.frequency.value = 920;
    padFilter.Q.value = 0.6;
    padFilter.connect(padGain);
    padGain.connect(ambienceBus);
    trackNodes = { rain, vinyl, warm, padGain, padFilter };
  }

  function triggerWarmChord() {
    // 严格仅在 AudioContext running 时调度，杜绝挂起态堆积和弦齐鸣爆音
    if (!ctx || ctx.state !== 'running' || !trackNodes || !ambienceActive || ambienceLevels.pad <= 0.01) {
      return;
    }
    const bank = CHORD_BANKS[chordBankIndex % CHORD_BANKS.length];
    const notes = bank[chordStep % bank.length];
    chordStep += 1;
    const now = ctx.currentTime;
    const dur = 4.6;
    for (let i = 0; i < notes.length; i++) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = i % 2 === 0 ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(notes[i], now);
      osc.detune.setValueAtTime((i - 2) * 3.5, now);
      const peak = 0.038 / Math.sqrt(notes.length);
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(peak, now + 1.15);
      g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      osc.connect(g);
      g.connect(trackNodes.padFilter);
      osc.start(now);
      osc.stop(now + dur + 0.08);
    }
  }

  function syncAmbienceGains() {
    const anyOn =
      ambienceLevels.rain > 0.01
      || ambienceLevels.vinyl > 0.01
      || ambienceLevels.warm > 0.01
      || ambienceLevels.pad > 0.01;
    if (!anyOn || !ambienceActive) {
      if (padTimer) { clearInterval(padTimer); padTimer = null; }
      if (ctx && trackNodes) {
        const now = ctx.currentTime;
        trackNodes.rain.gain.gain.setTargetAtTime(0, now, 0.18);
        trackNodes.vinyl.gain.gain.setTargetAtTime(0, now, 0.18);
        trackNodes.warm.gain.gain.setTargetAtTime(0, now, 0.18);
        trackNodes.padGain.gain.gain.setTargetAtTime(0, now, 0.25);
      }
      return;
    }
    ensureContext();
    if (!ctx || !trackNodes) return;
    const now = ctx.currentTime;
    trackNodes.rain.gain.gain.setTargetAtTime(ambienceLevels.rain * 0.26, now, 0.2);
    trackNodes.vinyl.gain.gain.setTargetAtTime(ambienceLevels.vinyl * 0.22, now, 0.2);
    trackNodes.warm.gain.gain.setTargetAtTime(ambienceLevels.warm * 0.34, now, 0.2);
    trackNodes.padGain.gain.gain.setTargetAtTime(ambienceLevels.pad * 0.95, now, 0.35);

    if (ambienceLevels.pad > 0.01 && !padTimer) {
      if (ctx.state === 'running') {
        triggerWarmChord();
      } else {
        ctx.resume().then(() => triggerWarmChord()).catch(() => {});
      }
      padTimer = setInterval(triggerWarmChord, 3800);
    } else if (ambienceLevels.pad <= 0.01 && padTimer) {
      clearInterval(padTimer);
      padTimer = null;
    }
  }

  function setAmbience(levels, { active, chordSet } = {}) {
    ambienceLevels = {
      rain: Math.max(0, Math.min(1, Number(levels.rain ?? ambienceLevels.rain) || 0)),
      vinyl: Math.max(0, Math.min(1, Number(levels.vinyl ?? ambienceLevels.vinyl) || 0)),
      warm: Math.max(0, Math.min(1, Number(levels.warm ?? ambienceLevels.warm) || 0)),
      pad: Math.max(0, Math.min(1, Number(levels.pad ?? ambienceLevels.pad) || 0)),
    };
    if (typeof chordSet === 'number') chordBankIndex = chordSet;
    if (typeof active === 'boolean') ambienceActive = active;
    syncAmbienceGains();
    return { ...ambienceLevels };
  }

  function loadMediaUrl(url) {
    if (!url) {
      audioEl.pause();
      if (audioEl.hasAttribute('src')) {
        audioEl.removeAttribute('src');
        audioEl.load();
      }
      return;
    }
    if (audioEl.getAttribute('src') !== url) {
      audioEl.src = url;
    }
  }

  async function playMedia() {
    ensureContext();
    if (audioEl.getAttribute('src')) {
      await audioEl.play();
    }
  }

  function pauseMedia() {
    audioEl.pause();
  }

  function seekSeconds(sec) {
    if (!audioEl.getAttribute('src') || !Number.isFinite(audioEl.duration) || audioEl.duration <= 0) return 0;
    const clamped = Math.max(0, Math.min(audioEl.duration - 0.1, Number(sec) || 0));
    audioEl.currentTime = clamped;
    return clamped;
  }

  function setVolume(vol) {
    masterVolume = Math.max(0, Math.min(1, Number(vol) || 0));
    applyGainState();
    return masterVolume;
  }

  function sampleSpectrum(isActive) {
    if (analyser && freqData && bands && isActive) {
      analyser.getByteFrequencyData(freqData);
      computeAppleSpectrum(freqData, bands, smoothState, agcRef);
    } else {
      for (let i = 0; i < SPECTRUM_BARS; i++) {
        smoothState.bars[i] += (0.06 - smoothState.bars[i]) * 0.16;
        smoothState.peaks[i] += (0.06 - smoothState.peaks[i]) * 0.14;
      }
    }
    return {
      bars: smoothState.bars,
      peaks: smoothState.peaks,
      islandBars: downsampleBars(smoothState.bars, 8),
      sidebarBars: downsampleBars(smoothState.bars, 4),
    };
  }

  return {
    audioEl,
    ensureContext,
    loadMediaUrl,
    playMedia,
    pauseMedia,
    seekSeconds,
    setVolume,
    setAmbience,
    setAmbienceActive: (active) => {
      ambienceActive = Boolean(active);
      syncAmbienceGains();
    },
    getAmbience: () => ({ ...ambienceLevels }),
    getVolume: () => masterVolume,
    sampleSpectrum,
  };
}

// --- visualizer.js ---
/**
 * DPR 对齐高清声学可视化渲染器：
 * - 模式 1：苹果声波柱（Liquid Bars，居中镜像圆头柱 + 微峰值光点）
 * - 模式 2：丝带声纹（Harmonic Ribbon，三层平滑谐波曲线）
 * - 静态整曲概览声波进度条（悬停预览指针 + 已播主色填充）
 */

function resizeCanvas(canvas) {
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function renderSpectrumCanvas(canvas, { bars, peaks, accent, accentSoft, mode = 'bars', phase = 0 }) {
  const surface = resizeCanvas(canvas);
  if (!surface) return;
  const { ctx, w, h } = surface;
  ctx.clearRect(0, 0, w, h);

  if (mode === 'ribbon') {
    renderRibbon(ctx, w, h, bars, accent, accentSoft, phase);
    return;
  }

  const count = bars.length;
  const gap = w < 300 ? 2 : 3;
  const barW = Math.max(2, (w - gap * (count - 1)) / count);
  const centerY = h * 0.54;
  const maxHalfH = h * 0.44;

  const grad = ctx.createLinearGradient(0, centerY - maxHalfH, 0, centerY + maxHalfH);
  grad.addColorStop(0, accent || '#6da8ff');
  grad.addColorStop(0.5, accentSoft || accent || '#6da8ff');
  grad.addColorStop(1, accent || '#6da8ff');

  for (let i = 0; i < count; i++) {
    const val = Math.max(0.05, Math.min(1, bars[i] || 0));
    const halfH = Math.max(2.5, val * maxHalfH);
    const x = i * (barW + gap);
    const y = centerY - halfH;
    const totalH = halfH * 2;

    ctx.fillStyle = grad;
    ctx.globalAlpha = 0.45 + val * 0.55;
    drawRoundedRect(ctx, x, y, barW, totalH, barW * 0.5);
    ctx.fill();

    // 柔和峰值胶囊点，提升苹果声学仪表精致度
    const pk = Math.max(val, peaks ? (peaks[i] || 0) : 0);
    if (pk > 0.18) {
      const peakY = centerY - pk * maxHalfH - 4;
      ctx.globalAlpha = 0.72;
      ctx.fillStyle = accent || '#6da8ff';
      drawRoundedRect(ctx, x, Math.max(2, peakY), barW, 2.2, 1.1);
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

function renderRibbon(ctx, w, h, bars, accent, accentSoft, phase) {
  const layers = [
    { amp: 1.0, alpha: 0.85, shift: 0, width: 2.2, color: accent || '#6da8ff' },
    { amp: 0.68, alpha: 0.45, shift: 1.3, width: 1.6, color: accentSoft || accent || '#6da8ff' },
    { amp: 0.42, alpha: 0.25, shift: 2.6, width: 1.2, color: accent || '#6da8ff' },
  ];
  const midY = h * 0.52;
  const maxAmp = h * 0.42;
  const count = bars.length;

  for (const layer of layers) {
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const t = i / (count - 1);
      const x = t * w;
      const envelope = Math.sin(t * Math.PI);
      const energy = bars[i] || 0.06;
      const y =
        midY
        + Math.sin(t * Math.PI * 5 + phase + layer.shift) * energy * maxAmp * layer.amp * envelope;
      if (i === 0) {
        ctx.moveTo(x, y);
      } else {
        const prevX = ((i - 1) / (count - 1)) * w;
        const cx = (prevX + x) * 0.5;
        ctx.quadraticCurveTo(prevX, y, cx, y);
      }
    }
    ctx.strokeStyle = layer.color;
    ctx.globalAlpha = layer.alpha;
    ctx.lineWidth = layer.width;
    ctx.lineCap = 'round';
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function renderWaveProgressCanvas(canvas, { peaks, progress = 0, hoverRatio = null, accent, mutedColor }) {
  const surface = resizeCanvas(canvas);
  if (!surface) return;
  const { ctx, w, h } = surface;
  ctx.clearRect(0, 0, w, h);

  const list = Array.isArray(peaks) && peaks.length > 0 ? peaks : new Array(72).fill(0.32);
  const count = list.length;
  const gap = w < 260 ? 1.5 : 2;
  const barW = Math.max(1.5, (w - gap * (count - 1)) / count);
  const centerY = h * 0.5;
  const maxH = h * 0.84;

  for (let i = 0; i < count; i++) {
    const ratio = (i + 0.5) / count;
    const amp = Math.max(0.14, Math.min(1, list[i] || 0.25));
    const bh = Math.max(3, amp * maxH);
    const x = i * (barW + gap);
    const y = centerY - bh * 0.5;

    const played = ratio <= progress;
    const hovered = hoverRatio !== null && ratio <= hoverRatio;
    if (played) {
      ctx.fillStyle = accent || '#6da8ff';
      ctx.globalAlpha = 0.95;
    } else if (hovered) {
      ctx.fillStyle = accent || '#6da8ff';
      ctx.globalAlpha = 0.45;
    } else {
      ctx.fillStyle = mutedColor || 'rgba(148, 163, 184, 0.34)';
      ctx.globalAlpha = 0.7;
    }
    drawRoundedRect(ctx, x, y, barW, bh, barW * 0.5);
    ctx.fill();
  }

  // 悬停预览细指针
  if (hoverRatio !== null) {
    const px = Math.max(1, Math.min(w - 1, hoverRatio * w));
    ctx.globalAlpha = 0.85;
    ctx.fillStyle = accent || '#6da8ff';
    ctx.fillRect(px - 0.75, 1, 1.5, h - 2);
  }
  ctx.globalAlpha = 1;
}

// --- lyrics.js ---
/**
 * LRC 歌词同步与点击跳转渲染模块。
 */

function findActiveLyricIndex(lines, currentSec) {
  if (!Array.isArray(lines) || lines.length === 0) return -1;
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  const target = (Number(currentSec) || 0) + 0.12;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= target) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function renderLyricsPanel(container, { lines, activeIdx, onSeek }) {
  if (!container) return;
  if (!Array.isArray(lines) || lines.length === 0) {
    container.dataset.trackSig = '';
    container.innerHTML = `<div class="wave-lyrics-empty">${tr('noLyrics')}</div>`;
    return;
  }

  const sig = `${lines.length}:${lines[0]?.text || ''}`;
  if (container.dataset.trackSig !== sig) {
    container.dataset.trackSig = sig;
    container.innerHTML = lines
      .map(
        (line, idx) =>
          `<button type="button" class="wave-lyric-line" data-lyric-idx="${idx}" data-time="${line.time}">${escapeHtml(line.text)}</button>`,
      )
      .join('');
    container.onclick = (ev) => {
      const btn = ev.target.closest('[data-time]');
      if (!btn || typeof onSeek !== 'function') return;
      const t = Number(btn.getAttribute('data-time'));
      if (Number.isFinite(t)) onSeek(t);
    };
  }

  const prevActive = Number(container.dataset.activeIdx ?? -2);
  if (prevActive !== activeIdx) {
    container.dataset.activeIdx = String(activeIdx);
    const items = container.querySelectorAll('.wave-lyric-line');
    items.forEach((node, idx) => {
      const dist = activeIdx >= 0 ? Math.abs(idx - activeIdx) : 99;
      node.classList.toggle('is-active', idx === activeIdx);
      node.classList.toggle('is-near', dist === 1);
      node.classList.toggle('is-past', activeIdx >= 0 && idx < activeIdx);
    });
    if (activeIdx >= 0 && items[activeIdx]) {
      items[activeIdx].scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// --- surfaces.js ---
/**
 * Spark 3.0 多表面投影（灵动岛 / 侧栏条）、系统媒体键（MediaSession）与 AI Agent Tools 注册。
 */
function fmtTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function createSurfaceBridge(controller) {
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

// --- ui-views.js ---
/**
 * 右侧面板视图渲染：曲库、播放队列、自定义歌单、四轨声景混音台与在线流。
 */


function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function trackBadge(track) {
  if (track.kind === 'ambient') return 'SYNTH';
  if (track.kind === 'stream') return 'LIVE';
  return track.format || 'AUDIO';
}

function renderTrackListHtml(tracks, { currentId, favoritesSet, emptyText }) {
  if (!tracks || tracks.length === 0) {
    return `<div class="wave-empty">${esc(emptyText || '暂无曲目，点击上方导入本地目录或音频')}</div>`;
  }
  return tracks
    .map((t) => {
      const active = t.id === currentId;
      const fav = favoritesSet.has(t.id);
      const durText = t.duration > 0 ? fmtTime(t.duration) : (t.kind === 'local' ? '--:--' : tr('liveStream'));
      const thumb = t.coverUrl
        ? `<img class="wave-row-cover" src="${esc(t.coverUrl)}" alt="" loading="lazy" />`
        : `<span class="wave-row-cover wave-row-cover--placeholder" style="background:${esc(t.gradient || 'var(--wave-fallback-cover)')}"></span>`;
      return `
        <div class="wave-track-row${active ? ' is-active' : ''}" data-play-id="${esc(t.id)}" role="button" tabindex="0">
          ${thumb}
          <div class="wave-row-meta">
            <div class="wave-row-title">${esc(t.title)}</div>
            <div class="wave-row-sub">${esc(t.artist)}${t.album ? ` · ${esc(t.album)}` : ''}</div>
          </div>
          <span class="wave-row-badge">${esc(trackBadge(t))}</span>
          <span class="wave-row-dur sk-mono">${esc(durText)}</span>
          <button type="button" class="wave-icon-mini${fav ? ' is-fav' : ''}" data-fav-id="${esc(t.id)}" title="收藏" aria-label="收藏">
            ${fav ? '♥' : '♡'}
          </button>
        </div>
      `;
    })
    .join('');
}

function renderLibraryPanel(state) {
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
        ${esc(f.label)} <span class="wave-chip-num">${f.count}</span>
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
    favoritesSet: state.favorites,
    emptyText: state.searchQuery ? '没有匹配的曲目' : '点击上方「添加音乐目录」导入你的本地无损或 MP3 曲库',
  });

  return `
    <div class="wave-lib-head">
      <div class="wave-search-wrap">
        <input type="search" id="wave-search" class="wave-search-input" value="${esc(state.searchQuery)}" placeholder="${esc(tr('searchPlaceholder'))}" />
      </div>
      <div class="wave-chip-row">${chipsHtml}</div>
      ${foldersHtml}
    </div>
    <div class="wave-scroll-list">${listHtml}</div>
  `;
}

function renderPlaylistsPanel(state) {
  const activePl = state.playlists.find((p) => p.id === state.selectedPlaylistId) || state.playlists[0] || null;
  const plChips = state.playlists
    .map(
      (pl) => `
      <div class="wave-pl-chip${activePl && pl.id === activePl.id ? ' is-active' : ''}">
        <button type="button" class="wave-pl-btn" data-select-pl="${esc(pl.id)}">
          ${esc(pl.name)} <span class="wave-chip-num">${pl.trackIds.length}</span>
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
        favoritesSet: state.favorites,
        emptyText: activePl ? '这个歌单暂时为空' : '新建歌单或收藏曲目后会展示在这里',
      })}
    </div>
  `;
}

function renderAmbiencePanel(state) {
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
              <div class="wave-fader-card">
                <div class="wave-fader-top">
                  <div>
                    <div class="wave-row-title">${item.name}</div>
                    <div class="wave-row-sub">${item.desc}</div>
                  </div>
                  <span class="wave-fader-val sk-mono">${val}%</span>
                </div>
                <input type="range" class="wave-range" min="0" max="100" value="${val}" data-amb-key="${item.key}" aria-label="${item.name}" />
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

// --- stage-render.js ---
/**
 * 主舞台播放区、时间/歌词同步与右侧面板视图更新器。
 */





function createStageRenderer({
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

// --- controller.js ---
/**
 * 播放控制与 AI Agent 操作逻辑（播放/切歌/跳转/歌单/声景/检索）。
 * 严格隔离「内置声景曲目配乐」与「用户自定义叠混层」，避免声景串味与暂停态误报。
 */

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

function createWaveController({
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
      getSurfaceBridge().pushSurfaces(true);
      return { playing: state.playing, title: t.title };
    },
    togglePlay() {
      if (!state.playing && state.ambienceSolo) {
        state.ambienceSolo = false;
        engine.setAmbienceActive(false);
        syncKeepAlive();
        getStageRenderer().renderNowPlaying();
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
      const slider = document.getElementById('wave-volume');
      if (slider) slider.value = String(Math.round(state.volume * 100));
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

// --- controls.js ---
/**
 * 事件绑定与 DOM 交互委托（播控、目录扫描、波形进度拖拽、右侧抽屉与快捷键）。
 */


function bindWaveEvents({
  state,
  controller,
  applySnapshot,
  selectTrack,
  getCurrentTrack,
  renderNowPlaying,
  renderSidePanel,
  drawProgressWave,
  scheduleSavePrefs,
}) {
  document.getElementById('btn-toggle')?.addEventListener('click', () => void controller.togglePlay());
  document.getElementById('btn-prev')?.addEventListener('click', () => void controller.stepTrack(-1));
  document.getElementById('btn-next')?.addEventListener('click', () => void controller.stepTrack(1));
  document.getElementById('btn-mode')?.addEventListener('click', () => controller.setPlayMode());
  document.getElementById('btn-visual-mode')?.addEventListener('click', () => {
    state.visualMode = state.visualMode === 'bars' ? 'ribbon' : 'bars';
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
    controller.setVolume(Number(ev.target.value) / 100);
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
    } else if (ev.code === 'ArrowRight' && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      void controller.stepTrack(1);
    } else if (ev.code === 'ArrowLeft' && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      void controller.stepTrack(-1);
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

  panelHost.addEventListener('input', (ev) => {
    if (ev.target.id === 'wave-search') {
      state.searchQuery = ev.target.value || '';
      renderSidePanel(true);
      return;
    }
    const ambKey = ev.target.getAttribute('data-amb-key');
    if (ambKey) {
      const val = Number(ev.target.value) / 100;
      // 拖动时跳过重绘侧栏 innerHTML，防止滑块节点被销毁中断拖动手势
      controller.applyAmbience({ [ambKey]: val }, { skipPanelRerender: true });
      const label = ev.target.closest('.wave-fader-card')?.querySelector('.wave-fader-val');
      if (label) label.textContent = `${Math.round(val * 100)}%`;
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

// --- app.js ---
/**
 * Flint Wave · 声学音乐台启动与状态组装。
 */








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
}

const engine = createAudioEngine({
  onTimeUpdate: (cur, dur) => {
    state.currentTime = cur;
    if (dur > 0) state.duration = dur;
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
    const palette = await extractCoverAccent(track.coverUrl, '#6da8ff');
    if (state.currentTrackId === track.id) {
      state.accent = palette.accent;
      state.accentSoft = palette.soft;
      applyAccentVars();
    }
  } else {
    state.accent = track.accent || '#6da8ff';
    state.accentSoft = track.accent || '#6da8ff';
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
    animPhase += audible ? 0.055 : 0.012;
    const spec = engine.sampleSpectrum(audible);
    state.lastSpectrum = spec;
    const canvas = document.getElementById('wave-spectrum-canvas');
    if (canvas && state.stageTab === 'wave') {
      renderSpectrumCanvas(canvas, {
        bars: spec.bars, peaks: spec.peaks, accent: state.accent,
        accentSoft: state.accentSoft, mode: state.visualMode, phase: animPhase,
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
  const slider = document.getElementById('wave-volume');
  if (slider) slider.value = String(Math.round(state.volume * 100));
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
