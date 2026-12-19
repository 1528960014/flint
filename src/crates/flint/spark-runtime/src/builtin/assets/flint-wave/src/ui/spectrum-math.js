/**
 * Apple Music 风格频谱声学数学引擎（纯函数，可直接单测）：
 * 人耳对数频段映射 + 粉红斜率补偿 + 动态 AGC + 双时间常数物理阻尼与峰值缓落。
 */
export const SPECTRUM_BARS = 48;

export function buildLogBandTable(fftSize, sampleRate, barCount = SPECTRUM_BARS) {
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

export function computeAppleSpectrum(freqBytes, bands, smoothState, agcRef) {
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

export function downsampleBars(bars, targetCount) {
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
