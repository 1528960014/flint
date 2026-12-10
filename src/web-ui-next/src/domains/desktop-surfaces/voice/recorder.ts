import { getDesktopSurfaceRole } from '@/daemon-sdk/domains/desktop-surfaces/desktopCards';
import {
  bytesToBase64, encodePcm16Wav, MAX_VOICE_BASE64_BYTES, toMono16k,
  VOICE_SAMPLE_RATE, voiceSampleLimit,
} from './wav';

export interface VoiceRecordingOptions {
  deviceId?: string;
  maxSeconds?: number;
  /** RMS in [0, 1]; no animation loop or microphone monitor output. */
  onLevel?: (level: number) => void;
  /** Abort on unmount, including while the browser permission prompt is open. */
  signal?: AbortSignal;
  /** Capture has stopped; finish() retrieves the bounded clip. Never implies submit. */
  onLimit?: () => void;
  onError?: (error: unknown) => void;
}

export interface VoiceRecordingResult {
  audioBase64: string;
  durationMs: number;
}

export interface VoiceRecordingHandle {
  finish(): Promise<VoiceRecordingResult>;
  cancel(): void;
}

const TIMESLICE_MS = 100;
const FINALIZE_TIMEOUT_MS = 30_000;
const aborted = () => new DOMException('Voice recording cancelled', 'AbortError');

function stopTracks(stream: MediaStream) {
  for (const track of stream.getTracks()) {
    try { track.stop(); } catch { /* Still release the other tracks. */ }
  }
}

function createMeter(stream: MediaStream, cleanups: Array<() => void>) {
  const context = new AudioContext();
  cleanups.push(() => { void context.close().catch(() => {}); });
  const source = context.createMediaStreamSource(stream);
  cleanups.push(() => source.disconnect());
  const analyser = context.createAnalyser();
  cleanups.push(() => analyser.disconnect());
  analyser.fftSize = 1024;
  source.connect(analyser); // Never connect the mic to speakers.
  const samples = new Float32Array(analyser.fftSize);
  return {
    ready: context.state === 'suspended' ? context.resume() : undefined,
    read() {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      return Math.min(1, Math.sqrt(sum / samples.length));
    },
  };
}

/** Only the trusted main renderer may ask the operator for a microphone. */
export async function startVoiceRecording(options: VoiceRecordingOptions = {}): Promise<VoiceRecordingHandle> {
  const { deviceId, signal, onLevel, onLimit, onError } = options;
  if (signal?.aborted) throw aborted();
  if (getDesktopSurfaceRole().kind !== 'main' || window.isSecureContext === false
    || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined'
    || typeof OfflineAudioContext === 'undefined' || (onLevel && typeof AudioContext === 'undefined')) {
    throw new Error('Voice capture unavailable');
  }
  const frameLimit = voiceSampleLimit(options.maxSeconds);

  return new Promise((ready, rejectStart) => {
    let phase: 'starting' | 'recording' | 'finishing' | 'done' = 'starting';
    let recorder: MediaRecorder | undefined;
    let readLevel: (() => number) | undefined;
    let timer: number | undefined;
    const inputCleanups: Array<() => void> = [];
    const chunks: Blob[] = [];
    let chunkBytes = 0;
    let limited = false;
    let failure: unknown;
    let result: Promise<VoiceRecordingResult> | undefined;
    let resolveFinish: ((clip: VoiceRecordingResult) => void) | undefined;
    let rejectFinish: ((error: unknown) => void) | undefined;

    function releaseInput() {
      readLevel = undefined;
      for (const cleanup of inputCleanups.splice(0).reverse()) {
        try { cleanup(); } catch { /* A failed disconnect must not strand the mic. */ }
      }
    }

    function releaseRecorder() {
      if (!recorder) return;
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* Already stopped. */ }
      recorder = undefined;
    }

    function dispose() {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      window.removeEventListener('pagehide', cancel);
      releaseRecorder();
      releaseInput();
      chunks.length = 0;
    }

    function fail(error: unknown, notify = true) {
      if (phase === 'done') return;
      const started = phase !== 'starting';
      failure = error;
      phase = 'done';
      dispose();
      rejectStart(error);
      rejectFinish?.(error);
      if (started && notify) onError?.(error);
    }

    function cancel() { fail(aborted(), false); }
    function interrupted() { fail(new Error('Voice capture interrupted: microphone disconnected')); }

    function notifyLimit() {
      if (limited) return;
      limited = true;
      onLimit?.();
    }

    async function encode() {
      if (phase !== 'finishing') { interrupted(); return; }
      try {
        const blob = new Blob(chunks, { type: recorder?.mimeType });
        chunks.length = 0;
        releaseRecorder();
        if (!blob.size) throw new Error('No audio samples recorded');
        const data = await blob.arrayBuffer();
        if (phase !== 'finishing') return;
        // No second live device/context. The offline decoder resamples natively
        // when possible; the PCM boundary still uses the actual decoded rate.
        const decoded = await new OfflineAudioContext(1, 1, VOICE_SAMPLE_RATE).decodeAudioData(data);
        if (phase !== 'finishing') return;
        if (Math.round(decoded.length * VOICE_SAMPLE_RATE / decoded.sampleRate) > frameLimit) notifyLimit();
        if (phase !== 'finishing') return; // The limit callback may cancel.
        const mono = toMono16k(decoded, frameLimit);
        if (!mono.length) throw new Error('No audio samples decoded');
        const audioBase64 = bytesToBase64(encodePcm16Wav(mono));
        phase = 'done';
        dispose();
        resolveFinish?.({ audioBase64, durationMs: Math.round(mono.length * 1000 / VOICE_SAMPLE_RATE) });
      } catch (error) { fail(error); }
    }

    function finish(): Promise<VoiceRecordingResult> {
      if (result) return result;
      if (phase !== 'recording' || !recorder) return Promise.reject(failure ?? aborted());
      result = new Promise((resolve, reject) => { resolveFinish = resolve; rejectFinish = reject; });
      phase = 'finishing';
      window.clearTimeout(timer);
      timer = window.setTimeout(() => fail(new Error('Voice finalization timed out')), FINALIZE_TIMEOUT_MS);
      try {
        // stop() queues the final dataavailable, then stop. Keep those handlers,
        // but release all live microphone hardware before waiting for either.
        recorder.stop();
        releaseInput();
      } catch (error) { fail(error); }
      return result;
    }

    async function open() {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: { ideal: 1 }, echoCancellation: true, noiseSuppression: true,
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
      });
      // getUserMedia itself is not abortable. A late grant still owns real tracks.
      if (phase !== 'starting') { stopTracks(stream); return; }
      inputCleanups.push(() => stopTracks(stream));
      const tracks = stream.getAudioTracks();
      if (!tracks.length) throw new DOMException('No microphone track', 'NotFoundError');
      for (const track of tracks) {
        if (track.readyState === 'ended') throw new Error('Microphone interrupted: device-ended');
        track.addEventListener('ended', interrupted);
        inputCleanups.push(() => track.removeEventListener('ended', interrupted));
      }
      if (onLevel) {
        const meter = createMeter(stream, inputCleanups);
        readLevel = meter.read;
        await meter.ready;
        if (phase !== 'starting') return;
      }

      recorder = new MediaRecorder(stream);
      recorder.onerror = () => fail(new Error('Voice capture interrupted: MediaRecorder failed'));
      recorder.ondataavailable = ({ data }) => {
        if (phase !== 'recording' && phase !== 'finishing') return;
        try {
          // Bound compressed staging too; never append an oversize final chunk.
          chunkBytes += data.size;
          if (chunkBytes > MAX_VOICE_BASE64_BYTES) throw new RangeError('Audio staging exceeds the voice limit');
          if (data.size) chunks.push(data);
          if (phase === 'recording' && readLevel && !document.hidden) onLevel?.(readLevel());
        } catch (error) { fail(error); }
      };
      recorder.onstop = () => { void encode(); };
      recorder.start(TIMESLICE_MS);
      phase = 'recording';
      timer = window.setTimeout(() => {
        if (phase !== 'recording') return;
        // Release even when the owner did not provide a limit callback.
        void finish().catch(() => {}); // fail() also notifies the owner via onError.
        notifyLimit();
      }, frameLimit * 1000 / VOICE_SAMPLE_RATE);
      ready({ finish, cancel });
    }

    signal?.addEventListener('abort', cancel, { once: true });
    window.addEventListener('pagehide', cancel);
    void open().catch(fail);
  });
}
