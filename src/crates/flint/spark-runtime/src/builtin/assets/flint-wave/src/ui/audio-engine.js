/**
 * 统一声学音频引擎：
 * - HTML5 <audio> 与 4 轨 WebAudio 氛围声景共用主总线
 * - 零空源误报错、零音量双倍衰减、挂起态零和弦堆积爆音
 */
import { CHORD_BANKS } from './presets.js';
import {
  SPECTRUM_BARS,
  buildLogBandTable,
  computeAppleSpectrum,
  downsampleBars,
} from './spectrum-math.js';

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

export function createAudioEngine({ onTimeUpdate, onEnded, onError }) {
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
