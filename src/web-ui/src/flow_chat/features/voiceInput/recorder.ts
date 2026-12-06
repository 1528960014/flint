import { bytesToBase64, encodePcm16Wav, toMono16k, VOICE_SAMPLE_RATE } from './wav';

export type VoiceRecorderErrorCode =
  | 'unavailable'
  | 'permission'
  | 'no-device'
  | 'device-busy'
  | 'interrupted'
  | 'failed';

export class VoiceRecorderError extends Error {
  readonly code: VoiceRecorderErrorCode;

  constructor(code: VoiceRecorderErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'VoiceRecorderError';
    this.code = code;
  }
}

export interface RecordingResult {
  wavBase64: string;
  seconds: number;
}

export interface ActiveRecording {
  /** Instantaneous loudness in 0..1 suitable for requestAnimationFrame polling. */
  getLevel(): number;
  stop(): Promise<RecordingResult>;
  cancel(): void;
}

export interface StartRecordingOptions {
  deviceId?: string;
  maxSeconds: number;
  onLimitReached?: () => void;
  onInterrupted?: (error: VoiceRecorderError) => void;
  signal?: AbortSignal;
}

const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
];
const TIMESLICE_MS = 250;
const LEVEL_GAIN = 5.0;
const UNDECODABLE_CLICK_MS = 500;

export function isVoiceCaptureSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return Boolean(
    window.isSecureContext
      && typeof navigator.mediaDevices?.getUserMedia === 'function'
      && typeof MediaRecorder !== 'undefined',
  );
}

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error
    ? String((error as { name: unknown }).name)
    : '';
}

function mapCaptureError(error: unknown): VoiceRecorderError {
  if (error instanceof VoiceRecorderError) return error;
  const message = error instanceof Error ? error.message : undefined;
  switch (errorName(error)) {
    case 'NotAllowedError':
    case 'SecurityError':
    case 'PermissionDeniedError':
      return new VoiceRecorderError('permission', message);
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return new VoiceRecorderError('no-device', message);
    case 'NotReadableError':
    case 'TrackStartError':
      return new VoiceRecorderError('device-busy', message);
    default:
      return new VoiceRecorderError('failed', message);
  }
}

function stopStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Track already ended.
    }
  }
}

async function acquireStream(deviceId?: string): Promise<MediaStream> {
  const audio = { echoCancellation: true, noiseSuppression: true };
  if (!deviceId) {
    return navigator.mediaDevices.getUserMedia({ audio });
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { ...audio, deviceId: { exact: deviceId } },
    });
  } catch (error) {
    const name = errorName(error);
    if (name !== 'OverconstrainedError' && name !== 'NotFoundError') {
      throw error;
    }
    return navigator.mediaDevices.getUserMedia({ audio });
  }
}

function pickMimeType(): string | undefined {
  if (typeof MediaRecorder.isTypeSupported !== 'function') return undefined;
  return MIME_CANDIDATES.find(candidate => MediaRecorder.isTypeSupported(candidate));
}

export async function startRecording(options: StartRecordingOptions): Promise<ActiveRecording> {
  if (!isVoiceCaptureSupported()) {
    throw new VoiceRecorderError('unavailable');
  }
  if (options.signal?.aborted) {
    throw new DOMException('Recording was cancelled', 'AbortError');
  }

  let stream: MediaStream;
  try {
    stream = await acquireStream(options.deviceId);
  } catch (error) {
    throw mapCaptureError(error);
  }

  if (options.signal?.aborted) {
    stopStream(stream);
    throw new DOMException('Recording was cancelled', 'AbortError');
  }

  const AudioContextCtor = window.AudioContext
    || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  const audioCtx = AudioContextCtor ? new AudioContextCtor() : null;
  let analyser: AnalyserNode | null = null;
  let timeDomain: Uint8Array<ArrayBuffer> | null = null;

  if (audioCtx) {
    try {
      const source = audioCtx.createMediaStreamSource(stream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      timeDomain = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
    } catch {
      analyser = null;
    }
  }

  const mimeType = pickMimeType();
  const recorder = mimeType
    ? new MediaRecorder(stream, { mimeType })
    : new MediaRecorder(stream);

  const chunks: Blob[] = [];
  const startedAt = Date.now();
  let cancelled = false;
  let stopped = false;
  let stopPromise: Promise<RecordingResult> | null = null;
  let limitTimer: ReturnType<typeof setTimeout> | null = null;

  const cleanupMedia = () => {
    if (limitTimer !== null) {
      clearTimeout(limitTimer);
      limitTimer = null;
    }
    stopStream(stream);
    if (audioCtx) {
      void audioCtx.close().catch(() => {});
    }
  };

  recorder.ondataavailable = (event: BlobEvent) => {
    if (event.data && event.data.size > 0) {
      chunks.push(event.data);
    }
  };

  const track = stream.getAudioTracks()[0];
  if (track) {
    track.onended = () => {
      if (!stopped && !cancelled) {
        cancelled = true;
        cleanupMedia();
        options.onInterrupted?.(new VoiceRecorderError('interrupted', 'Microphone disconnected'));
      }
    };
  }

  recorder.onerror = () => {
    if (!stopped && !cancelled) {
      cancelled = true;
      cleanupMedia();
      options.onInterrupted?.(new VoiceRecorderError('interrupted', 'MediaRecorder failed'));
    }
  };

  recorder.start(TIMESLICE_MS);

  if (options.maxSeconds > 0) {
    limitTimer = setTimeout(() => {
      if (!stopped && !cancelled) {
        options.onLimitReached?.();
      }
    }, options.maxSeconds * 1000);
  }

  const decodeAndEncode = async (): Promise<RecordingResult> => {
    const elapsedMs = Date.now() - startedAt;
    const blob = new Blob(chunks, { type: mimeType || recorder.mimeType || 'audio/webm' });
    if (blob.size === 0) {
      return { wavBase64: '', seconds: elapsedMs / 1000 };
    }

    const rawBuffer = await blob.arrayBuffer();
    const DecodeCtx = window.AudioContext
      || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!DecodeCtx) {
      throw new VoiceRecorderError('unavailable', 'AudioContext decode is unavailable');
    }
    const decodeCtx = new DecodeCtx();
    try {
      const decoded = await decodeCtx.decodeAudioData(rawBuffer.slice(0));
      const samples16k = toMono16k(decoded);
      const wavBytes = encodePcm16Wav(samples16k, VOICE_SAMPLE_RATE);
      return {
        wavBase64: bytesToBase64(wavBytes),
        seconds: decoded.duration || elapsedMs / 1000,
      };
    } catch (error) {
      if (elapsedMs < UNDECODABLE_CLICK_MS) {
        return { wavBase64: '', seconds: elapsedMs / 1000 };
      }
      throw new VoiceRecorderError(
        'failed',
        error instanceof Error ? error.message : 'Failed to decode recorded audio',
      );
    } finally {
      void decodeCtx.close().catch(() => {});
    }
  };

  const stop = (): Promise<RecordingResult> => {
    if (stopPromise) return stopPromise;
    stopped = true;
    stopPromise = new Promise<RecordingResult>((resolve, reject) => {
      if (cancelled) {
        cleanupMedia();
        reject(new DOMException('Recording was cancelled', 'AbortError'));
        return;
      }
      const finish = () => {
        cleanupMedia();
        decodeAndEncode().then(resolve, reject);
      };
      if (recorder.state === 'inactive') {
        finish();
        return;
      }
      recorder.onstop = finish;
      try {
        recorder.stop();
      } catch {
        finish();
      }
    });
    return stopPromise;
  };

  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    stopped = true;
    try {
      if (recorder.state !== 'inactive') {
        recorder.onstop = null;
        recorder.stop();
      }
    } catch {
      // Ignore stop errors during cancel.
    }
    cleanupMedia();
  };

  const getLevel = (): number => {
    if (stopped || cancelled || !analyser || !timeDomain) return 0;
    analyser.getByteTimeDomainData(timeDomain);
    let sumSq = 0;
    for (let i = 0; i < timeDomain.length; i += 1) {
      const normalized = (timeDomain[i] - 128) / 128;
      sumSq += normalized * normalized;
    }
    const rms = Math.sqrt(sumSq / timeDomain.length);
    return Math.min(1, rms * LEVEL_GAIN);
  };

  return { getLevel, stop, cancel };
}
