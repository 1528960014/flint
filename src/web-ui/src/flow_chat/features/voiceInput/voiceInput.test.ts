import { describe, expect, it, vi } from 'vitest';
import { bytesToBase64, encodePcm16Wav, toMono16k, VOICE_SAMPLE_RATE } from './wav';
import {
  formatVoiceShortcutLabel,
  parseVoiceShortcut,
  setVoiceShortcutCaptureActive,
  ShortcutGesture,
} from './shortcutGesture';

describe('voiceInput wav encoding', () => {
  it('encodes mono 16kHz PCM16 RIFF WAV header and samples', () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1.0, -1.0]);
    const wav = encodePcm16Wav(samples, VOICE_SAMPLE_RATE);
    expect(wav.byteLength).toBe(44 + samples.length * 2);

    const view = new DataView(wav.buffer);
    const riff = String.fromCharCode(wav[0], wav[1], wav[2], wav[3]);
    const wave = String.fromCharCode(wav[8], wav[9], wav[10], wav[11]);
    expect(riff).toBe('RIFF');
    expect(wave).toBe('WAVE');
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);

    const b64 = bytesToBase64(wav);
    expect(b64.startsWith('UklGR')).toBe(true);
  });

  it('downmixes stereo 48kHz audio to mono 16kHz', () => {
    const length = 480;
    const ch0 = new Float32Array(length).fill(0.8);
    const ch1 = new Float32Array(length).fill(0.2);
    const fakeBuffer = {
      numberOfChannels: 2,
      length,
      sampleRate: 48_000,
      getChannelData: (idx: number) => (idx === 0 ? ch0 : ch1),
    } as unknown as AudioBuffer;

    const mono = toMono16k(fakeBuffer);
    expect(mono.length).toBe(160);
    expect(mono[0]).toBeCloseTo(0.5, 4);
  });
});

describe('voiceInput toggle shortcut', () => {
  it('toggles immediately on press for custom regular keys and chords (press once start, press again stop)', () => {
    let active = false;
    const actions = {
      isActive: () => active,
      start: vi.fn(() => { active = true; }),
      stop: vi.fn(() => { active = false; }),
      cancel: vi.fn(() => { active = false; }),
    };
    const shortcut = parseVoiceShortcut('F2')!;
    const gesture = new ShortcutGesture(shortcut, actions);

    expect(gesture.keyDown({ code: 'F2', repeat: false, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false })).toBe(true);
    expect(actions.start).toHaveBeenCalledTimes(1);

    // Releasing the key must NOT stop recording.
    gesture.keyUp({ code: 'F2' });
    expect(actions.stop).not.toHaveBeenCalled();

    // Pressing again stops recording.
    expect(gesture.keyDown({ code: 'F2', repeat: false, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false })).toBe(true);
    expect(actions.stop).toHaveBeenCalledTimes(1);
    gesture.keyUp({ code: 'F2' });
    expect(actions.start).toHaveBeenCalledTimes(1);
  });

  it('toggles cleanly for lone modifier without triggering on Ctrl+C', () => {
    let active = false;
    const actions = {
      isActive: () => active,
      start: vi.fn(() => { active = true; }),
      stop: vi.fn(() => { active = false; }),
      cancel: vi.fn(() => { active = false; }),
    };
    const shortcut = parseVoiceShortcut('ControlRight')!;
    const gesture = new ShortcutGesture(shortcut, actions);

    // Clean press + release starts recording.
    gesture.keyDown({ code: 'ControlRight', repeat: false, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false });
    gesture.keyUp({ code: 'ControlRight' });
    expect(actions.start).toHaveBeenCalledTimes(1);

    // Next press immediately stops recording.
    gesture.keyDown({ code: 'ControlRight', repeat: false, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false });
    expect(actions.stop).toHaveBeenCalledTimes(1);
    gesture.keyUp({ code: 'ControlRight' });
    expect(actions.start).toHaveBeenCalledTimes(1);

    // Pressing another key while modifier is down must not start dictation.
    gesture.keyDown({ code: 'ControlRight', repeat: false, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false });
    gesture.keyDown({ code: 'KeyC', repeat: false, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false });
    gesture.keyUp({ code: 'ControlRight' });
    expect(actions.start).toHaveBeenCalledTimes(1);

    // Shortcut capture lock suppresses triggers.
    setVoiceShortcutCaptureActive(true);
    gesture.keyDown({ code: 'ControlRight', repeat: false, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false });
    gesture.keyUp({ code: 'ControlRight' });
    setVoiceShortcutCaptureActive(false);
    expect(actions.start).toHaveBeenCalledTimes(1);
  });

  it('formats shortcut labels cleanly', () => {
    expect(formatVoiceShortcutLabel('ControlRight')).toBe('右 Ctrl');
    expect(formatVoiceShortcutLabel('Alt+KeyV')).toBe('Alt + V');
    expect(formatVoiceShortcutLabel('F2')).toBe('F2');
  });
});
