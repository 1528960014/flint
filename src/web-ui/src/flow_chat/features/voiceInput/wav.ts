/**
 * 16 kHz mono PCM16 WAV encoder and audio buffer resampler for voice dictation.
 */

export const VOICE_SAMPLE_RATE = 16_000;

/**
 * Downmixes an AudioBuffer to mono and resamples to 16 kHz Float32 samples.
 */
export function toMono16k(buffer: AudioBuffer): Float32Array {
  const { numberOfChannels, length, sampleRate } = buffer;
  const mono = new Float32Array(length);
  if (numberOfChannels === 1) {
    mono.set(buffer.getChannelData(0));
  } else {
    const scale = 1 / Math.max(1, numberOfChannels);
    for (let ch = 0; ch < numberOfChannels; ch += 1) {
      const channel = buffer.getChannelData(ch);
      for (let i = 0; i < length; i += 1) {
        mono[i] += channel[i] * scale;
      }
    }
  }

  if (sampleRate === VOICE_SAMPLE_RATE) {
    return mono;
  }

  const ratio = sampleRate / VOICE_SAMPLE_RATE;
  const targetLen = Math.max(1, Math.round(length / ratio));
  const out = new Float32Array(targetLen);
  for (let i = 0; i < targetLen; i += 1) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(length - 1, left + 1);
    const frac = pos - left;
    out[i] = mono[left] * (1 - frac) + mono[right] * frac;
  }
  return out;
}

/**
 * Encodes mono Float32 samples (-1..1) into a standard PCM16 RIFF/WAVE Uint8Array.
 */
export function encodePcm16Wav(samples: Float32Array, sampleRate = VOICE_SAMPLE_RATE): Uint8Array {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const pcm = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(offset, pcm, true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

/**
 * Converts a Uint8Array into standard base64 in chunks to avoid stack overflow on long recordings.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + CHUNK));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}
