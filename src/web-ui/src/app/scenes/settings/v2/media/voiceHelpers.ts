import type { VoiceLocalModelStatus } from '@/infrastructure/api/service-api/VoiceInputAPI';
import type { VoiceInputSettings } from '@/infrastructure/config/types';

export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
export const DEFAULT_GEMINI_MODEL_ID = 'gemini-flash-lite-latest';
export const DEFAULT_CLOUD_BASE_URL = 'https://api.siliconflow.cn/v1';
export const DEFAULT_CLOUD_MODEL_ID = 'FunAudioLLM/SenseVoiceSmall';

export const DEFAULT_VOICE_INPUT: Required<VoiceInputSettings> = {
  enabled: true,
  provider: 'local',
  model_id: 'sensevoice-small-int8',
  default_language: 'auto',
  max_recording_seconds: 60,
  microphone_device_id: '',
  download_source: 'auto',
  shortcut_code: 'ControlRight',
  cloud_base_url: DEFAULT_CLOUD_BASE_URL,
  cloud_api_key: '',
  cloud_model_id: DEFAULT_CLOUD_MODEL_ID,
  gemini_base_url: DEFAULT_GEMINI_BASE_URL,
  gemini_api_key: '',
  gemini_model_id: DEFAULT_GEMINI_MODEL_ID,
  correction_enabled: true,
  correction_model_id: '',
};

export type VoiceProvider = 'local' | 'gemini' | 'cloud';

export interface CloudTestState {
  status: 'idle' | 'testing' | 'ok' | 'error';
  message?: string;
  elapsedMs?: number;
}

export interface VocabFeedback {
  tone: 'ok' | 'err' | 'muted';
  text: string;
}

export function clampVoiceSeconds(value: number): number {
  if (!Number.isFinite(value)) return 60;
  return Math.max(10, Math.min(300, Math.round(value)));
}

export function formatVoiceMegabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export function modelProgressPercent(model: VoiceLocalModelStatus): number {
  const { completedBytes, totalBytes } = model.preparation;
  return totalBytes > 0 ? Math.min(100, Math.round((completedBytes / totalBytes) * 100)) : 0;
}

export function normalizeVoiceShortcutEvent(event: KeyboardEvent): string | null {
  if (event.code === 'Escape') return null;
  if (
    event.code === 'ControlRight' || event.code === 'ControlLeft'
    || event.code === 'AltRight' || event.code === 'AltLeft'
    || event.code === 'MetaRight' || event.code === 'MetaLeft'
  ) {
    return event.code;
  }
  const mods: string[] = [];
  if (event.ctrlKey) mods.push('Ctrl');
  if (event.altKey) mods.push('Alt');
  if (event.shiftKey) mods.push('Shift');
  if (event.metaKey) mods.push('Meta');
  if (event.code === 'ShiftLeft' || event.code === 'ShiftRight') return null;
  return mods.length > 0 ? `${mods.join('+')}+${event.code}` : event.code;
}

export function isRemoteWorkspace(ws: unknown): boolean {
  if (!ws || typeof ws !== 'object') return false;
  const rec = ws as Record<string, unknown>;
  if (rec.isRemote === true || rec.remote === true) return true;
  if (rec.connectionId || rec.remoteConnectionId || rec.sshHost || rec.dockerContainer) return true;
  return rec.workspaceKind === 'remote' || rec.kind === 'remote';
}

export function readProviderVoiceFields(
  config: Required<VoiceInputSettings>,
  isGemini: boolean,
): { apiKey: string; baseUrl: string; modelId: string } {
  if (isGemini) {
    return {
      apiKey: config.gemini_api_key ?? '',
      baseUrl: config.gemini_base_url || DEFAULT_GEMINI_BASE_URL,
      modelId: config.gemini_model_id || DEFAULT_GEMINI_MODEL_ID,
    };
  }
  return {
    apiKey: config.cloud_api_key ?? '',
    baseUrl: config.cloud_base_url || DEFAULT_CLOUD_BASE_URL,
    modelId: config.cloud_model_id || DEFAULT_CLOUD_MODEL_ID,
  };
}

export function mergeVoiceInputConfig(raw?: Partial<VoiceInputSettings> | null): Required<VoiceInputSettings> {
  const src = raw ?? {};
  return {
    ...DEFAULT_VOICE_INPUT,
    ...src,
    gemini_api_key: src.gemini_api_key ?? '',
    gemini_base_url: src.gemini_base_url || DEFAULT_GEMINI_BASE_URL,
    gemini_model_id: src.gemini_model_id || DEFAULT_GEMINI_MODEL_ID,
    cloud_base_url: src.cloud_base_url || DEFAULT_CLOUD_BASE_URL,
    cloud_model_id: src.cloud_model_id || DEFAULT_CLOUD_MODEL_ID,
  };
}

export function rollbackVoiceFields(
  current: Required<VoiceInputSettings>,
  patch: Partial<VoiceInputSettings>,
  previous: Map<keyof VoiceInputSettings, unknown>,
): Required<VoiceInputSettings> {
  const rolledBack: Required<VoiceInputSettings> = { ...current };
  for (const [key, oldVal] of previous) {
    if (rolledBack[key] === patch[key]) {
      (rolledBack as Record<string, unknown>)[key] = oldVal;
    }
  }
  return rolledBack;
}

export async function listAudioInputDevices(): Promise<Array<{ deviceId: string; label: string }>> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return [];
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all
      .filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default')
      .map((d, idx) => ({ deviceId: d.deviceId, label: d.label || `Mic ${idx + 1}` }));
  } catch {
    return [];
  }
}
