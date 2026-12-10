import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as surfaces from '@/daemon-sdk/domains/desktop-surfaces/desktopCards';
import { startVoiceRecording } from './recorder';
import { MAX_VOICE_BASE64_BYTES, MAX_VOICE_SAMPLES, VOICE_SAMPLE_RATE } from './wav';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

class Track extends EventTarget {
  readyState = 'live';
  stop = vi.fn(() => { this.readyState = 'ended'; });
}

class Recorder {
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  start = vi.fn(() => { this.state = 'recording'; });
  stop = vi.fn(() => { this.state = 'inactive'; });
  data(...bytes: number[]) { this.ondataavailable?.({ data: new Blob([Uint8Array.from(bytes)]) }); }
  flush() { this.data(3); this.onstop?.(); }
}

function setup() {
  const tracks = [new Track(), new Track()] as const;
  const stream = { getTracks: () => tracks, getAudioTracks: () => tracks };
  const getUserMedia = vi.fn(async () => stream);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('isSecureContext', true);

  const recorder = new Recorder();
  const Recording = vi.fn(class { constructor() { return recorder; } });
  vi.stubGlobal('MediaRecorder', Recording);
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const analyser = { fftSize: 0, disconnect: vi.fn(),
    getFloatTimeDomainData: vi.fn((a: Float32Array) => { a.fill(0.25); }) };
  const context = { state: 'running', createMediaStreamSource: vi.fn(() => source),
    createAnalyser: vi.fn(() => analyser), resume: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  const Context = vi.fn(class { constructor() { return context; } });
  vi.stubGlobal('AudioContext', Context);
  const decoded = { sampleRate: 48_000, length: 480, numberOfChannels: 2,
    getChannelData: vi.fn((i: number) => new Float32Array(480).fill(i === 0 ? -0.25 : 0.5)) };
  const decode = vi.fn(async (_data: ArrayBuffer) => decoded);
  const Offline = vi.fn(class { decodeAudioData = decode; });
  vi.stubGlobal('OfflineAudioContext', Offline);
  const released = () => {
    for (const track of tracks) expect(track.stop).toHaveBeenCalledTimes(1);
    expect(recorder.ondataavailable).toBeNull();
    expect(recorder.onerror).toBeNull();
    expect(recorder.onstop).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  };
  return { tracks, stream, getUserMedia, Recording, recorder, Context, context, source, analyser,
    Offline, decode, decoded, released };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(surfaces, 'getDesktopSurfaceRole').mockReturnValue({ kind: 'main' });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('microphone ownership', () => {
  it.each([undefined, 'desktop-card-1', 'main'])('rejects an unverified window (label: %s) before requesting permission', async label => {
    const h = setup();
    vi.mocked(surfaces.getDesktopSurfaceRole).mockRestore();
    vi.stubGlobal('__FLINT_DESKTOP_HOST__', label && { host: 'electron', window: { label, supportsNativeControls: true } });
    await expect(startVoiceRecording()).rejects.toThrow(/unavailable/);
    expect(h.getUserMedia).not.toHaveBeenCalled();
  });

  it('does not grant a verified desktop card microphone access', async () => {
    const h = setup();
    vi.mocked(surfaces.getDesktopSurfaceRole).mockReturnValue({ kind: 'desktop-card', cardId: 'card-1' });
    await expect(startVoiceRecording()).rejects.toThrow(/unavailable/);
    expect(h.getUserMedia).not.toHaveBeenCalled();
  });

  it('never requests permission on an insecure origin even with the main role', async () => {
    const h = setup();
    vi.stubGlobal('isSecureContext', false);
    await expect(startVoiceRecording()).rejects.toThrow(/unavailable/);
    expect(h.getUserMedia).not.toHaveBeenCalled();
  });

  it('makes no request if already aborted, unsupported or given an invalid limit', async () => {
    const h = setup();
    await expect(startVoiceRecording({ signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(startVoiceRecording({ maxSeconds: NaN })).rejects.toThrow(RangeError);
    vi.stubGlobal('MediaRecorder', undefined);
    await expect(startVoiceRecording()).rejects.toThrow(/unavailable/);
    expect(h.getUserMedia).not.toHaveBeenCalled();
  });

  it.each(['NotAllowedError', 'NotFoundError', 'OverconstrainedError', 'NotReadableError'])(
    'preserves %s on open; never retries with an unselected device', async name => {
      const h = setup();
      const error = new DOMException('Cannot acquire selected microphone', name);
      h.getUserMedia.mockRejectedValue(error);
      await expect(startVoiceRecording({ deviceId: 'selected' })).rejects.toBe(error);
      expect(h.getUserMedia).toHaveBeenCalledExactlyOnceWith({
        audio: expect.objectContaining({ deviceId: { exact: 'selected' } }),
      });
      expect(h.Recording).not.toHaveBeenCalled();
      expect(h.Context).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(['abort', 'pagehide'])('rejects on %s without waiting for permission and stops a late grant', async mode => {
    const h = setup();
    const grant = deferred<typeof h.stream>();
    h.getUserMedia.mockReturnValue(grant.promise);
    const controller = new AbortController();
    const pending = startVoiceRecording({ signal: controller.signal, onLevel: vi.fn() });
    if (mode === 'abort') controller.abort(); else window.dispatchEvent(new Event('pagehide'));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    grant.resolve(h.stream);
    await Promise.resolve();
    h.released();
    expect(h.Context).not.toHaveBeenCalled();
    expect(h.Recording).not.toHaveBeenCalled();
  });

  it('unwinds a partial graph immediately on abort during resume; late resume cannot start a recorder', async () => {
    const h = setup();
    const resumed = deferred<void>();
    h.context.state = 'suspended';
    h.context.resume.mockReturnValue(resumed.promise);
    const controller = new AbortController();
    const pending = startVoiceRecording({ onLevel: vi.fn(), signal: controller.signal });
    await Promise.resolve();
    expect(h.context.resume).toHaveBeenCalledOnce();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    h.released();
    expect(h.analyser.disconnect).toHaveBeenCalledOnce();
    expect(h.source.disconnect).toHaveBeenCalledOnce();
    expect(h.context.close).toHaveBeenCalledOnce();
    resumed.resolve();
    await Promise.resolve();
    expect(h.Recording).not.toHaveBeenCalled();
  });

  it.each(['ended track', 'context', 'analyser', 'resume', 'recorder', 'start'])(
    'releases resources acquired before a setup failure at %s', async point => {
      const h = setup();
      const error = new Error('setup failed');
      const broken = () => { throw error; };
      if (point === 'ended track') h.tracks[1].readyState = 'ended';
      if (point === 'context') vi.stubGlobal('AudioContext', class { constructor() { broken(); } });
      if (point === 'analyser') h.context.createAnalyser.mockImplementation(broken);
      if (point === 'resume') { h.context.state = 'suspended'; h.context.resume.mockRejectedValue(error); }
      if (point === 'recorder') vi.stubGlobal('MediaRecorder', class { constructor() { broken(); } });
      if (point === 'start') h.recorder.start.mockImplementation(broken);
      await expect(startVoiceRecording({ onLevel: vi.fn() })).rejects.toThrow();
      h.released();
      if (point !== 'ended track' && point !== 'context') {
        expect(h.source.disconnect).toHaveBeenCalledOnce();
        expect(h.context.close).toHaveBeenCalledOnce();
      }
    },
  );

  it('captures real RMS and final data, releases hardware before decode, and finishes only once', async () => {
    const h = setup();
    const onLevel = vi.fn();
    const visible = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const session = await startVoiceRecording({ onLevel });
    expect(h.source.connect).toHaveBeenCalledExactlyOnceWith(h.analyser);
    h.recorder.data(1);
    expect(onLevel).toHaveBeenLastCalledWith(0.25);
    h.analyser.getFloatTimeDomainData.mockImplementation(a => { a.fill(0); });
    h.recorder.data(2);
    expect(onLevel).toHaveBeenLastCalledWith(0);
    visible.mockReturnValue(true);
    h.recorder.data();
    expect(onLevel).toHaveBeenCalledTimes(2);
    const first = session.finish();
    expect(session.finish()).toBe(first);
    expect(h.tracks[0].stop).toHaveBeenCalledOnce();
    expect(h.context.close).toHaveBeenCalledOnce();
    expect(h.source.disconnect).toHaveBeenCalledOnce();
    expect(h.analyser.disconnect).toHaveBeenCalledOnce();
    h.recorder.flush();
    const { audioBase64, durationMs } = await first;
    expect(Array.from(new Uint8Array(h.decode.mock.calls[0]![0]))).toEqual([1, 2, 3]);
    expect(durationMs).toBe(10); // decoded audio, not wall clock or blob size
    const bytes = Buffer.from(audioBase64, 'base64');
    expect(bytes.readUInt32LE(24)).toBe(16_000);
    expect(bytes.readUInt32LE(40)).toBe(320);
    expect(bytes.readInt16LE(44)).toBe(4096);
    session.cancel();
    expect(h.recorder.stop).toHaveBeenCalledOnce();
    expect(onLevel).toHaveBeenCalledTimes(2);
    h.released();
  });

  it.each(['track', 'recorder', 'unexpected stop', 'staging'])('fails closed on %s interruption', async point => {
    const h = setup();
    const onError = vi.fn();
    const session = await startVoiceRecording({ onError });
    if (point === 'track') h.tracks[1].dispatchEvent(new Event('ended'));
    if (point === 'recorder') h.recorder.onerror?.();
    if (point === 'unexpected stop') h.recorder.onstop?.();
    if (point === 'staging') h.recorder.ondataavailable?.({ data: new Blob([new Uint8Array(MAX_VOICE_BASE64_BYTES + 1)]) });
    await expect(session.finish()).rejects.toThrow();
    h.released();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(h.decode).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'abort', 'pagehide'])('settles a pending finish on %s even before the final stop event', async mode => {
    const h = setup();
    const controller = new AbortController();
    const onLevel = vi.fn();
    const onError = vi.fn();
    const session = await startVoiceRecording({ signal: controller.signal, onLevel, onError });
    const queuedData = h.recorder.ondataavailable;
    const queuedStop = h.recorder.onstop;
    const result = session.finish();
    if (mode === 'cancel') session.cancel();
    else if (mode === 'abort') controller.abort();
    else window.dispatchEvent(new Event('pagehide'));
    session.cancel();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    queuedData?.({ data: new Blob(['late']) });
    queuedStop?.();
    expect(h.Offline).not.toHaveBeenCalled();
    expect(onLevel).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    h.released();
  });

  it('discards a late blob read without opening a decoder', async () => {
    const h = setup();
    const read = deferred<ArrayBuffer>();
    vi.spyOn(Blob.prototype, 'arrayBuffer').mockReturnValue(read.promise);
    const session = await startVoiceRecording();
    const result = session.finish();
    h.recorder.flush();
    session.cancel();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    read.resolve(new ArrayBuffer(1));
    await Promise.resolve();
    expect(h.Offline).not.toHaveBeenCalled();
    h.released();
  });

  it('rejects immediately during non-abortable decode and never encodes its stale result', async () => {
    const h = setup();
    const began = deferred<void>();
    const decoded = deferred<typeof h.decoded>();
    h.decode.mockImplementation(() => { began.resolve(); return decoded.promise; });
    const session = await startVoiceRecording();
    const result = session.finish();
    h.recorder.flush();
    await began.promise;
    session.cancel();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    decoded.resolve(h.decoded);
    await Promise.resolve();
    expect(h.decoded.getChannelData).not.toHaveBeenCalled();
    h.released();
  });

  it.each(['stop throws', 'lost stop', 'empty', 'decode'])('reports %s and clears listeners, timers and tracks', async point => {
    const h = setup();
    const onError = vi.fn();
    const session = await startVoiceRecording({ onError });
    if (point === 'stop throws') h.recorder.stop.mockImplementation(() => { throw new Error('cannot stop'); });
    if (point === 'decode') h.decode.mockRejectedValue(new Error('invalid codec'));
    const result = session.finish();
    if (point === 'lost stop') vi.advanceTimersByTime(30_001);
    if (point === 'empty') h.recorder.onstop?.();
    if (point === 'decode') h.recorder.flush();
    await expect(result).rejects.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    h.released();
  });

  it('auto-stops even without an onLimit callback before 300 seconds at the base64 ceiling', async () => {
    const h = setup();
    const session = await startVoiceRecording();
    const deadline = Math.floor(MAX_VOICE_SAMPLES * 1000 / VOICE_SAMPLE_RATE);
    vi.advanceTimersByTime(deadline - 1);
    expect(h.recorder.stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2);
    expect(h.recorder.stop).toHaveBeenCalledOnce();
    expect(h.tracks[1].stop).toHaveBeenCalledOnce();
    h.recorder.flush();
    await expect(session.finish()).resolves.toMatchObject({ durationMs: 10 });
    h.released();
  });

  it.each(['timer', 'decoded frames'])('applies the shorter preference limit on %s, reporting once even on reentry', async mode => {
    const h = setup();
    const onLimit = vi.fn(() => { void session.finish(); });
    const session = await startVoiceRecording({ maxSeconds: 0.005, onLimit });
    if (mode === 'timer') vi.advanceTimersByTime(5);
    const result = session.finish();
    h.recorder.flush();
    const clip = await result;
    expect(clip.durationMs).toBe(5);
    expect(Buffer.from(clip.audioBase64, 'base64').length).toBe(44 + 2 * 80);
    expect(onLimit).toHaveBeenCalledTimes(1);
    expect(h.Context).not.toHaveBeenCalled();
    h.released();
  });
});
