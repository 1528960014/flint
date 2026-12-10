/** Wire format accepted by flint_voice_transcribe: mono, little-endian PCM16 RIFF/WAVE. */
export const VOICE_SAMPLE_RATE = 16_000;
export const MAX_VOICE_SECONDS = 300;
export const MAX_VOICE_BASE64_BYTES = 12 * 1024 * 1024;

const HEADER_BYTES = 44;
const SAMPLE_BYTES = 2;
// Four base64 ASCII bytes transport at most three binary bytes, including the WAV header.
export const MAX_VOICE_SAMPLES = Math.min(
  MAX_VOICE_SECONDS * VOICE_SAMPLE_RATE,
  Math.floor((Math.floor(MAX_VOICE_BASE64_BYTES / 4) * 3 - HEADER_BYTES) / SAMPLE_BYTES),
);

export function voiceSampleLimit(maxSeconds = MAX_VOICE_SECONDS): number {
  if (!Number.isFinite(maxSeconds) || maxSeconds * VOICE_SAMPLE_RATE < 1) {
    throw new RangeError('Invalid voice recording time limit');
  }
  return Math.min(MAX_VOICE_SAMPLES, Math.floor(maxSeconds * VOICE_SAMPLE_RATE));
}

type AudioSamples = Pick<AudioBuffer, 'length' | 'sampleRate' | 'numberOfChannels' | 'getChannelData'>;

/**
 * Mix channels equally. Downsampling averages the source interval for each output
 * frame (fractional boundaries matter at 44.1 kHz); upsampling interpolates.
 * A caller stopping at a limit can keep the prefix despite recorder/codec latency.
 */
export function toMono16k(buffer: AudioSamples, truncateAt?: number): Float32Array {
  const { length, sampleRate, numberOfChannels } = buffer;
  if (!Number.isSafeInteger(length) || length < 0 || !Number.isFinite(sampleRate)
    || sampleRate <= 0 || !Number.isSafeInteger(numberOfChannels) || numberOfChannels < 1) {
    throw new RangeError('Invalid audio buffer');
  }
  const ratio = sampleRate / VOICE_SAMPLE_RATE;
  let count = Math.round(length / ratio);
  if (truncateAt !== undefined) {
    if (!Number.isSafeInteger(truncateAt) || truncateAt < 0 || truncateAt > MAX_VOICE_SAMPLES) {
      throw new RangeError('Invalid audio frame limit');
    }
    count = Math.min(count, truncateAt);
  }
  if (count > MAX_VOICE_SAMPLES) throw new RangeError('Audio exceeds the voice payload limit');

  const output = new Float32Array(count);
  for (let ch = 0; ch < numberOfChannels; ch++) {
    const input = buffer.getChannelData(ch);
    if (input.length !== length) throw new RangeError('Invalid audio channel length');
    for (let i = 0; i < count; i++) {
      const start = i * ratio;
      const first = Math.floor(start);
      let sample = input[first]!;
      if (ratio > 1) {
        const end = Math.min(length, (i + 1) * ratio);
        let sum = 0;
        for (let j = first; j < end; j++) {
          sum += input[j]! * (Math.min(j + 1, end) - Math.max(j, start));
        }
        sample = sum / (end - start);
      } else if (ratio < 1) {
        sample += (input[Math.min(first + 1, length - 1)]! - sample) * (start - first);
      }
      output[i] = output[i]! + sample / numberOfChannels;
    }
  }
  return output;
}

export function encodePcm16Wav(samples: Float32Array): Uint8Array<ArrayBuffer> {
  if (samples.length > MAX_VOICE_SAMPLES) throw new RangeError('Audio exceeds the voice payload limit');
  const dataBytes = samples.length * SAMPLE_BYTES;
  const bytes = new Uint8Array(HEADER_BYTES + dataBytes);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, bytes.length - 8, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt (with trailing space)
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, VOICE_SAMPLE_RATE, true);
  view.setUint32(28, VOICE_SAMPLE_RATE * SAMPLE_BYTES, true);
  view.setUint16(32, SAMPLE_BYTES, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(HEADER_BYTES + i * SAMPLE_BYTES, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (4 * Math.ceil(bytes.length / 3) > MAX_VOICE_BASE64_BYTES) {
    throw new RangeError('Base64 audio exceeds the voice payload limit');
  }
  // Multiple of three: only the last piece may have padding. No full-size binary string.
  const chunkSize = 3 * 8192;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + chunkSize))));
  }
  return parts.join('');
}
