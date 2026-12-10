import { canUseDesktopVoice, voiceDomain } from '@/daemon-sdk/domains/desktop-surfaces/voice';
import { daemonEventStream } from '@/daemon-sdk/eventStream';
import type { VoiceCaptureSettings, VoiceDictationPorts } from './dictation';
import { startVoiceRecording } from './recorder';
import { VOICE_SAMPLE_RATE, voiceSampleLimit } from './wav';

export function canCaptureDesktopVoice(): boolean {
  return canUseDesktopVoice() && window.isSecureContext !== false &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof MediaRecorder === 'function' &&
    typeof AudioContext === 'function' && typeof OfflineAudioContext === 'function';
}

export async function readCapturePreferences(signal: AbortSignal): Promise<VoiceCaptureSettings> {
  const p = await voiceDomain.readCaptureConfig(signal);
  return { ...p, maxSeconds: voiceSampleLimit(p.maxSeconds) / VOICE_SAMPLE_RATE };
}

export function watchVoiceConfiguration(changed: () => void) {
  if (!canUseDesktopVoice()) return () => {};
  const off = voiceDomain.onConfigChanged(changed);
  const reconnect = daemonEventStream.onStateChange(state => { if (state === 'ready') changed(); });
  return () => { off(); reconnect(); };
}

export const desktopVoicePorts: VoiceDictationPorts = {
  async record(options, settings) {
    if (!canCaptureDesktopVoice()) throw new Error('Voice capture unavailable');
    // A missing local model is a settings action, not authorization to download
    // hundreds of MB or silently send the user's recording to the cloud.
    if (settings.provider === 'local') {
      const catalog = await voiceDomain.getCatalog(options.signal);
      if (!catalog.supported || !catalog.runtimeReady ||
          !catalog.models.some(m => m.id === settings.modelId && m.preparation.phase === 'ready')) {
        throw new Error('voice/not-ready');
      }
    }
    return startVoiceRecording(options);
  },
  async transcribe(clip, settings, signal) {
    const reply = await voiceDomain.transcribe({
      wavBase64: clip.audioBase64, provider: settings.provider, modelId: settings.modelId, language: settings.language,
    }, signal);
    return reply.text;
  },
  async correct(raw, settings, signal) {
    const reply = await voiceDomain.correct({ text: raw, modelId: settings.correctionModelId || undefined, timeoutMs: 3000 }, signal);
    return reply.text;
  },
};
