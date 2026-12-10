import { daemonSdk } from '@/daemon-sdk';
import { configPreference, yesNo } from './preferences';

interface SlipwingStatus {
  supported: boolean; status: string; error?: string | null; defaultMode: string; defaultBrowser?: string;
  browserConnection?: { status: string }; configSaved?: boolean; runtimeApplied?: boolean;
}
type SlipwingKey = 'mode' | 'browser';
export async function readSlipwing(signal?: AbortSignal) {
  const r = await daemonSdk.rpc.invoke<{slipwing?: SlipwingStatus}>('computer_use_get_status', undefined,
    { idempotent: true, timeoutTier: 'heavy', signal });
  if (!r?.slipwing || typeof r.slipwing.status !== 'string') throw new Error('宿主没有返回 Slipwing 状态');
  return r.slipwing;
}
export async function saveSlipwing(key: SlipwingKey, value: string) {
  const result = await daemonSdk.rpc.invoke<SlipwingStatus>('slipwing_set_default_' + key,
    {request: { [key]: value }}, {timeoutTier: 'heavy'});
  if (result?.[key === 'mode' ? 'defaultMode' : 'defaultBrowser'] !== value ||
      result.configSaved !== true || result.runtimeApplied !== true) {
    throw new Error(result?.error || '未确认偏好已保存并应用到 Slipwing 运行时，请核实后重试');
  }
}

export const VOICE = [
  configPreference('app.ai_experience.voice_input.enabled', '启用语音输入', true, yesNo),
  configPreference('app.ai_experience.voice_input.default_language', '听写语言', 'auto',
    [['auto','自动识别'], ['zh','中文'], ['en','English']]),
  configPreference('app.ai_experience.voice_input.correction_enabled', '听写文本纠错', true, yesNo),
];

export async function readClients(signal: AbortSignal) {
  const rows = await daemonSdk.acp.listClients(signal);
  if (!Array.isArray(rows) || !rows.every(r => typeof r?.id === 'string' && typeof r.status === 'string')) throw new Error('ACP 引擎状态无效');
  return rows;
}
export async function readFingerprint(signal: AbortSignal) {
  const r = await daemonSdk.rpc.invoke<{installed: boolean; kernelVersion?: string; runningInstances?: unknown[]; error?: string}>(
    'fingerprint_browser_get_status', undefined, { idempotent: true, signal });
  if (typeof r?.installed !== 'boolean') throw new Error('指纹浏览器状态无效');
  return r;
}
export async function readVoice(signal: AbortSignal) {
  const r = await daemonSdk.rpc.invoke<{supported: boolean; runtimeReady: boolean; models: Array<{id: string; name: string; preparation?: { phase: string }}>}>(
    'flint_voice_get_catalog', undefined, { idempotent: true, signal });
  if (typeof r?.supported !== 'boolean' || typeof r.runtimeReady !== 'boolean' || !Array.isArray(r.models)) throw new Error('语音引擎状态无效');
  return r;
}
