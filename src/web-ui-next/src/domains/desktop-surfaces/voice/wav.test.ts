import { describe, expect, it, vi } from 'vitest';
import {
  bytesToBase64, encodePcm16Wav, MAX_VOICE_BASE64_BYTES, MAX_VOICE_SAMPLES,
  MAX_VOICE_SECONDS, toMono16k, VOICE_SAMPLE_RATE, voiceSampleLimit,
} from './wav';

function audio(sampleRate: number, ...channels: number[][]) {
  const data = channels.map(channel => Float32Array.from(channel));
  return { sampleRate, numberOfChannels: data.length, length: data[0]?.length ?? 0,
    getChannelData: (i: number) => data[i]! };
}

describe('16 kHz mono PCM16 wire format', () => {
  it('writes a consistent 44-byte RIFF header and saturated signed little-endian samples', () => {
    const pcm = Float32Array.of(-2, -1, -0.5, 0, 0.5, 1, 2, NaN);
    const wav = encodePcm16Wav(pcm);
    const view = new DataView(wav.buffer);
    const text = (i: number) => String.fromCharCode(...wav.subarray(i, i + 4));
    expect([0, 8, 12, 36].map(text)).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
    expect(view.getUint32(4, true) + 8).toBe(wav.length);
    expect(view.getUint32(16, true)).toBe(16);
    expect([20, 22].map(i => view.getUint16(i, true))).toEqual([1, 1]);
    expect([24, 28].map(i => view.getUint32(i, true))).toEqual([16000, 32000]);
    expect([32, 34].map(i => view.getUint16(i, true))).toEqual([2, 16]);
    expect(view.getUint32(40, true)).toBe(wav.length - 44);
    expect(Array.from(pcm, (_, i) => view.getInt16(44 + 2 * i, true)))
      .toEqual([-32768, -32768, -16384, 0, 16384, 32767, 32767, 0]);
  });

  it('mixes every channel and averages 48 kHz intervals instead of picking every third sample', () => {
    const input = audio(48_000, [1, -1, 0, -1, 1, 0], [0, 0, 0, 1, 1, 1]);
    expect(Array.from(toMono16k(input))).toEqual([0, 0.5]);
    expect(Array.from(input.getChannelData(0))).toEqual([1, -1, 0, -1, 1, 0]);
  });

  it('weights fractional 44.1 kHz windows and does not read past the last partial window', () => {
    const frames = toMono16k(audio(44_100, [0, 0, 1, 0, 0]));
    const ratio = 44_100 / 16_000;
    expect(frames).toHaveLength(2);
    expect(frames[0]).toBeCloseTo((ratio - 2) / ratio);
    expect(frames[1]).toBeCloseTo((3 - ratio) / (5 - ratio));
  });

  it('preserves native-rate audio and interpolates lower sample rates including the tail', () => {
    expect(Array.from(toMono16k(audio(16_000, [0.25, -0.25])))).toEqual([0.25, -0.25]);
    expect(Array.from(toMono16k(audio(8000, [0, 1, 0])))).toEqual([0, 0.5, 1, 0.5, 0, 0]);
    expect(toMono16k(audio(48_000, []))).toHaveLength(0);
    expect(Array.from(toMono16k(audio(16_000, [1, 0, -1]), 2))).toEqual([1, 0]);
  });

  it('rejects invalid metadata or oversize input before allocating a corresponding output', () => {
    const getChannelData = vi.fn();
    const tooLong = { length: 301 * VOICE_SAMPLE_RATE, sampleRate: VOICE_SAMPLE_RATE, numberOfChannels: 1, getChannelData };
    expect(() => toMono16k(tooLong)).toThrow(RangeError);
    expect(() => toMono16k({ ...tooLong, sampleRate: 0 })).toThrow(RangeError);
    expect(() => toMono16k({ ...tooLong, numberOfChannels: 0 })).toThrow(RangeError);
    expect(() => toMono16k(tooLong, MAX_VOICE_SAMPLES + 1)).toThrow(RangeError);
    expect(getChannelData).not.toHaveBeenCalled();
    expect(() => toMono16k(audio(16_000, [1], []))).toThrow(RangeError);
  });

  it('base64 round-trips across chunk boundaries with padding only at the very end', () => {
    const bytes = Uint8Array.from({ length: 70_001 }, (_, i) => i % 251);
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    expect(bytesToBase64(bytes.subarray(0, 0))).toBe('');
  });

  it('caps both 300 s and 12 MiB on the wire including header, expansion and padding', () => {
    expect(MAX_VOICE_SECONDS).toBe(300);
    expect(MAX_VOICE_BASE64_BYTES).toBe(12 * 1024 * 1024);
    expect(voiceSampleLimit()).toBe(4_718_570);
    expect(voiceSampleLimit(600)).toBe(MAX_VOICE_SAMPLES);
    expect(voiceSampleLimit(60)).toBe(60 * VOICE_SAMPLE_RATE);
    for (const limit of [-1, 0, NaN, Infinity]) expect(() => voiceSampleLimit(limit)).toThrow(RangeError);
    const exact = encodePcm16Wav(new Float32Array(MAX_VOICE_SAMPLES));
    expect(bytesToBase64(exact).length).toBe(MAX_VOICE_BASE64_BYTES);
    expect(() => bytesToBase64(new Uint8Array(exact.length + 1))).toThrow(RangeError);
    expect(() => encodePcm16Wav(new Float32Array(MAX_VOICE_SAMPLES + 1))).toThrow(RangeError);
  });
});
