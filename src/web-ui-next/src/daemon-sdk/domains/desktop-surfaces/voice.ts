import { daemonEventStream } from '../../eventStream';
import { daemonRpc } from '../../rpcClient';
import type { RpcCallOptions } from '../../types/common';
import { getDesktopSurfaceRole } from './desktopCards';

export const VOICE_CONFIG_PATH = 'app.ai_experience.voice_input';
export const VOICE_PREPARATION_PROGRESS_EVENT = 'flint://voice-preparation-progress';
export type VoiceProvider = 'local' | 'cloud' | 'gemini';
export type VoiceDownloadSource = 'auto' | 'official' | 'mirror';

/** Settings snapshot, never a copy of the secret-bearing config subtree. */
export interface VoiceInputConfig {
  enabled: boolean;
  provider: VoiceProvider;
  model_id: string;
  default_language: string;
  max_recording_seconds: number;
  microphone_device_id: string;
  download_source: VoiceDownloadSource;
  shortcut_code: string;
  cloud_base_url: string;
  hasCloudApiKey: boolean;
  cloud_model_id: string;
  correction_enabled: boolean;
  correction_model_id: string;
}

/** Composer reads only the leaves needed by a recording. Submission is a
 * per-recording intent, not a daemon config key. */
export interface VoiceCaptureConfig {
  enabled: boolean;
  provider: VoiceProvider;
  modelId: string;
  language: string;
  maxSeconds: number;
  microphoneId: string;
  shortcut: string;
  correct: boolean;
  correctionModelId: string;
}

export interface VoiceCloudProfile {
  provider: 'cloud' | 'gemini';
  baseUrl: string;
  modelId: string;
  /** Omit to use the stored key at the *same endpoint*. Empty clears it on save. */
  apiKey?: string;
}

export interface VoicePreparationState {
  phase: 'unprepared' | 'downloading' | 'verifying' | 'ready' | 'failed' | 'cancelled';
  completedBytes: number;
  totalBytes: number;
  step?: 'runtime' | 'model' | 'verify';
  resource?: string;
  source?: string;
  error?: string;
}
export interface VoicePreparationProgress { modelId: string; preparation: VoicePreparationState }
export interface VoiceLocalModelStatus {
  id: string;
  name: string;
  engine: string;
  languages: string[];
  ramHint: string;
  description: string;
  recommended: boolean;
  downloadBytes: number;
  preparation: VoicePreparationState;
}
export interface VoiceCatalogResponse {
  supported: boolean;
  runtimeReady: boolean;
  platformId?: string | null;
  maxAudioSeconds: number;
  maxAudioBytes: number;
  models: VoiceLocalModelStatus[];
}
export interface VoiceTranscribeRequest {
  wavBase64: string;
  provider: VoiceProvider;
  modelId?: string;
  language?: string;
}
export interface VoiceTranscribeResponse {
  text: string; audioSeconds: number; inferenceSeconds: number; provider: string; modelId: string;
}
export interface VoiceCorrectRequest { text: string; modelId?: string; timeoutMs?: number }
export interface VoiceCorrectResponse {
  text: string; changes: { from: string; to: string; inVocabulary: boolean }[];
  modelName: string; elapsedMs: number;
}
export interface VoiceVocabularyEntry { term: string; aliases: string[]; source: string; addedAt: string }
export interface VoiceVocabularySnapshot { terms: VoiceVocabularyEntry[]; maxTerms: number }
export interface VoiceVocabularyInput { term: string; aliases?: string[]; source?: 'manual' | 'workspace' }
export interface VoiceVocabAddResponse { vocabulary: VoiceVocabularySnapshot; added: number; merged: number }
export interface VoiceCloudTestResponse { success: boolean; elapsedMs: number; reachableOnly: boolean }

const defaults: VoiceInputConfig = {
  enabled: true, provider: 'local', model_id: 'sensevoice-small-int8', default_language: 'auto',
  max_recording_seconds: 60, microphone_device_id: '', download_source: 'auto', shortcut_code: 'ControlRight',
  cloud_base_url: 'https://api.siliconflow.cn/v1', hasCloudApiKey: false, cloud_model_id: 'FunAudioLLM/SenseVoiceSmall',
  correction_enabled: true, correction_model_id: '',
};
const captureKeys = ['enabled', 'provider', 'model_id', 'cloud_model_id', 'default_language',
  'max_recording_seconds', 'microphone_device_id', 'shortcut_code', 'correction_enabled', 'correction_model_id'] as const;

const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const string = (v: unknown): v is string => typeof v === 'string';
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(string);
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const uint = (v: unknown): v is number => number(v) && Number.isSafeInteger(v);
const bool = (v: unknown): v is boolean => typeof v === 'boolean';
function invalid(): never { throw new Error('Invalid voice service response'); }
const field = (key: string) => VOICE_CONFIG_PATH + '.' + key;
class MissingVoiceConfig extends Error {}

export const canUseDesktopVoice = () => getDesktopSurfaceRole().kind === 'main';

// Bind the entire operation, including any credential-bearing follow-up, to
// its initiating page. A different main page cannot consume an old receipt.
function bindMain(signal?: AbortSignal) {
  function check() {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError'); // never propagate signal.reason
    if (!canUseDesktopVoice()) throw new Error('Verified main window required for voice');
  }
  check();
  const owner = window, href = owner.location.href;
  return () => {
    check();
    if (window !== owner || window.location.href !== href) throw new Error('Voice window or route changed');
  };
}

/** Do not propagate host errors containing request audio, transcripts, URLs or API keys. */
function safeError(e: unknown): Error {
  if (object(e) && (e.kind === 'ABORTED' || e.name === 'AbortError')) return new DOMException('Aborted', 'AbortError');
  if (object(e) && e.kind === 'TIMEOUT') return new Error('Voice request timed out');
  if (object(e) && e.kind === 'DISCONNECTED') return new Error('Voice service unavailable');
  if (object(e) && e.kind === 'METHOD_NOT_FOUND') return new Error('Voice command unsupported');
  if (object(e) && e.kind === 'OVERSIZED_FRAME') return new Error('Voice request too large');
  const tag = object(e) && string(e.message) && /^(voice\/(?:unknown-provider|not-ready|invalid-audio|failed))(?=:|$)/.exec(e.message);
  return new Error(tag ? tag[1] : 'Voice request not confirmed');
}
const read: RpcCallOptions = { idempotent: true, timeoutTier: 'standard' };
function bindRequest(signal?: AbortSignal) {
  const current = bindMain(signal);
  return async (command: string, payload: Record<string, unknown>, options: RpcCallOptions = {}) => {
    current();
    let value: unknown;
    try {
      value = await daemonRpc.invoke(command, { request: payload }, { ...options, signal });
    } catch (error) {
      current(); // A stale not-found is not permission to use defaults or read more paths.
      const paths = command === 'get_config' ? [payload.path] : command === 'get_configs' ? payload.paths : [];
      if (object(error) && (error.kind === undefined || error.kind === 'RPC_ERROR') && Array.isArray(paths) &&
        paths.some(p => error.message === "Config path not found: '" + p + "'")) throw new MissingVoiceConfig();
      throw safeError(error);
    }
    current();
    if (value === undefined) return invalid(); // not JSON null
    return value;
  };
}
type Request = ReturnType<typeof bindRequest>;
function listen(event: string, listener: (v: unknown) => void) {
  const current = bindMain();
  let active = true;
  const off = daemonEventStream.listen(event, value => {
    if (!active) return;
    try { current(); } catch { return; }
    listener(value);
  });
  return () => { if (active) { active = false; off(); } };
}

function isPreparation(v: unknown): v is VoicePreparationState {
  return object(v) && ['unprepared', 'downloading', 'verifying', 'ready', 'failed', 'cancelled'].some(p => p === v.phase)
    && uint(v.completedBytes) && uint(v.totalBytes)
    && [undefined, 'runtime', 'model', 'verify'].some(s => s === v.step)
    && [v.resource, v.source, v.error].every(s => s === undefined || string(s));
}
function preparationDTO({ phase, completedBytes, totalBytes, step, resource, source, error }: VoicePreparationState): VoicePreparationState {
  // Download errors may contain a proxy URL or response body.
  return { phase, completedBytes, totalBytes, step, resource, source, ...(error !== undefined && { error: 'Voice preparation failed' }) };
}
function isModel(v: unknown): v is VoiceLocalModelStatus {
  return object(v) && [v.id, v.name, v.engine, v.ramHint, v.description].every(string) && strings(v.languages)
    && bool(v.recommended) && uint(v.downloadBytes) && isPreparation(v.preparation);
}
function vocabularyDTO(v: unknown): VoiceVocabularySnapshot {
  if (!object(v) || !uint(v.maxTerms) || !Array.isArray(v.terms)) return invalid();
  const terms = v.terms.map((e: unknown) => object(e) && string(e.term) && strings(e.aliases) && string(e.source) && string(e.addedAt)
    ? { term: e.term, aliases: e.aliases, source: e.source, addedAt: e.addedAt } : invalid());
  return { maxTerms: v.maxTerms, terms };
}

/** Never send a credential over cleartext (except loopback), or to a URL with
 * embedded credentials, query, fragment or ambiguous authority. */
export function isVoiceCloudEndpoint(value: string): boolean {
  try {
    if (!/^https?:\/\/[^/\\\s?#]/.test(value) || /[\\?#\s]/.test(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
  } catch { return false; }
}
const camel = (key: string) => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
// Same precedence as parse_resolved_voice_config; never spread a secret-bearing object into a UI snapshot.
const leaf = (raw: Record<string, unknown>, key: string) => Object.hasOwn(raw, key) ? raw[key] : raw[camel(key)];
function decodeConfig(raw: Record<string, unknown>): VoiceInputConfig {
  const config = { ...defaults };
  for (const key of ['model_id', 'cloud_model_id', 'default_language', 'shortcut_code', 'microphone_device_id',
    'cloud_base_url', 'correction_model_id'] as const) {
    const v = leaf(raw, key);
    if (v !== undefined) config[key] = string(v) ? v : invalid();
  }
  for (const key of ['enabled', 'correction_enabled'] as const) {
    const v = leaf(raw, key);
    if (v !== undefined) config[key] = bool(v) ? v : invalid();
  }
  const provider = raw.provider, source = leaf(raw, 'download_source');
  const seconds = leaf(raw, 'max_recording_seconds'), secret = leaf(raw, 'cloud_api_key');
  if (provider !== undefined) config.provider = provider === 'local' || provider === 'cloud' || provider === 'gemini' ? provider : invalid();
  if (source !== undefined) config.download_source = source === 'auto' || source === 'official' || source === 'mirror' ? source : invalid();
  if (seconds !== undefined) config.max_recording_seconds = uint(seconds) ? Math.max(10, Math.min(300, seconds)) : invalid();
  if (secret !== undefined) config.hasCloudApiKey = string(secret) ? !!secret.trim() : invalid();
  if (!isVoiceCloudEndpoint(config.cloud_base_url)) config.cloud_base_url = '';
  return config;
}
async function readRaw(request: Request): Promise<Record<string, unknown>> {
  try {
    const raw = await request('get_config', { path: VOICE_CONFIG_PATH }, read);
    return object(raw) ? raw : invalid();
  } catch (error) {
    if (error instanceof MissingVoiceConfig) return {};
    throw error;
  }
}
async function readConfig(signal?: AbortSignal) { return decodeConfig(await readRaw(bindRequest(signal))); }

async function readCaptureConfig(signal?: AbortSignal): Promise<VoiceCaptureConfig> {
  const request = bindRequest(signal);
  let entries: Record<string, unknown>;
  try {
    const batch = await request('get_configs', { paths: captureKeys.map(field) }, read);
    if (!object(batch)) return invalid();
    entries = Object.fromEntries(captureKeys.map(k => [k,
      Object.hasOwn(batch, field(k)) && batch[field(k)] !== undefined ? batch[field(k)] : invalid()]));
  } catch (error) {
    if (!(error instanceof MissingVoiceConfig)) throw error;
    // get_configs fails the whole batch on one missing leaf. Never fetch the
    // secret-bearing parent to recover a legacy partial write.
    entries = Object.fromEntries(await Promise.all(captureKeys.map(async k => {
      for (const name of new Set([k, camel(k)])) {
        try { return [k, await request('get_config', { path: field(name) }, read)]; }
        catch (e) { if (!(e instanceof MissingVoiceConfig)) throw e; }
      }
      return [k, undefined];
    })));
  }
  const c = decodeConfig(entries);
  return { enabled: c.enabled, provider: c.provider, modelId: c.provider === 'local' ? c.model_id : c.cloud_model_id,
    language: c.default_language, maxSeconds: c.max_recording_seconds, microphoneId: c.microphone_device_id,
    shortcut: c.shortcut_code, correct: c.correction_enabled, correctionModelId: c.correction_model_id };
}

const basicKeys = ['enabled', 'model_id', 'default_language', 'max_recording_seconds', 'microphone_device_id',
  'download_source', 'shortcut_code', 'correction_enabled', 'correction_model_id'] as const;
type BasicKey = typeof basicKeys[number];
async function setConfig(request: Request, path: string, value: unknown) {
  if (await request('set_config', { path, value }) !== 'Configuration updated successfully') invalid();
}
async function writeLeaf(path: string, value: unknown, signal?: AbortSignal) {
  const request = bindRequest(signal);
  await setConfig(request, path, value);
  if (await request('get_config', { path }, read) !== value) throw new Error('Voice setting not confirmed');
}
async function writePreference<K extends BasicKey>(key: K, value: VoiceInputConfig[K], signal?: AbortSignal) {
  // A TS-only key restriction would allow a stand-alone endpoint write at runtime.
  if (!basicKeys.includes(key) || value === undefined || decodeConfig({ [key]: value })[key] !== value)
    throw new Error('Invalid voice preference');
  await writeLeaf(field(key), value, signal);
}

function cloudArgs(profile: VoiceCloudProfile, raw: Record<string, unknown>) {
  const c = decodeConfig(raw);
  if ((profile.provider !== 'cloud' && profile.provider !== 'gemini') || !string(profile.baseUrl) ||
    !string(profile.modelId) || (profile.apiKey !== undefined && !string(profile.apiKey))) throw new Error('Invalid cloud profile');
  const baseUrl = profile.baseUrl.trim().replace(/\/+$/, '');
  if (!isVoiceCloudEndpoint(baseUrl) || !profile.modelId.trim()) throw new Error('Invalid cloud endpoint or model');
  const sameEndpoint = (c.provider === 'local' || c.provider === profile.provider) && baseUrl === c.cloud_base_url.replace(/\/+$/, '');
  if (!sameEndpoint && c.hasCloudApiKey && profile.apiKey === undefined) throw new Error('New endpoint requires a new key');
  const saved = leaf(raw, 'cloud_api_key');
  return { provider: profile.provider, baseUrl, modelId: profile.modelId.trim(),
    apiKey: profile.apiKey?.trim() ?? (sameEndpoint && string(saved) ? saved.trim() : '') };
}

export const voiceDomain = {
  readConfig, readCaptureConfig, writePreference,
  async useLocalProvider(signal?: AbortSignal) {
    await writeLeaf(field('provider'), 'local', signal);
  },
  async saveCloudProfile(profile: VoiceCloudProfile, signal?: AbortSignal): Promise<VoiceInputConfig> {
    const request = bindRequest(signal);
    const raw = await readRaw(request);
    const { baseUrl, modelId, apiKey, provider } = cloudArgs(profile, raw);
    const patch = { provider, cloud_base_url: baseUrl, cloud_model_id: modelId, cloud_api_key: apiKey };
    const next: Record<string, unknown> = { ...raw, ...patch };
    // Preserve unknown settings. Keep existing legacy aliases consistent, even on key rotation/clear.
    for (const [k, value] of Object.entries(patch)) if (Object.hasOwn(raw, camel(k))) next[camel(k)] = value;
    await setConfig(request, VOICE_CONFIG_PATH, next);
    const verified = await readRaw(request);
    if (!Object.entries(patch).every(([k, v]) => verified[k] === v &&
      (!Object.hasOwn(raw, camel(k)) || verified[camel(k)] === v))) throw new Error('Cloud settings not confirmed');
    return decodeConfig(verified);
  },
  onConfigChanged(listener: () => void) {
    return listen('config://changed', e => {
      if (!object(e) || !Object.hasOwn(e, 'path')) return;
      const p = e.path;
      if (p === null || p === '' || p === VOICE_CONFIG_PATH || (string(p) && (p.startsWith(VOICE_CONFIG_PATH + '.') ||
        VOICE_CONFIG_PATH.startsWith(p + '.')))) listener(); // never forward event.value
    });
  },
  async getCatalog(signal?: AbortSignal): Promise<VoiceCatalogResponse> {
    const v = await bindRequest(signal)('flint_voice_get_catalog', {}, read);
    if (!object(v) || !bool(v.supported) || !bool(v.runtimeReady) || !uint(v.maxAudioSeconds)
      || !uint(v.maxAudioBytes) || !Array.isArray(v.models) || !v.models.every(isModel)
      || !(v.platformId === null || string(v.platformId))) return invalid();
    const models = v.models.map(({ id, name, engine, languages, ramHint, description, recommended, downloadBytes, preparation }) =>
      ({ id, name, engine, languages, ramHint, description, recommended, downloadBytes, preparation: preparationDTO(preparation) }));
    return { supported: v.supported, runtimeReady: v.runtimeReady, platformId: v.platformId,
      maxAudioSeconds: v.maxAudioSeconds, maxAudioBytes: v.maxAudioBytes, models };
  },
  onPreparationProgress(listener: (progress: VoicePreparationProgress) => void) {
    return listen(VOICE_PREPARATION_PROGRESS_EVENT, v => {
      if (object(v) && string(v.modelId) && v.modelId.trim() && isPreparation(v.preparation))
        listener({ modelId: v.modelId, preparation: preparationDTO(v.preparation) });
    });
  },
  async prepareModel(modelId: string, downloadSource: VoiceDownloadSource = 'auto', signal?: AbortSignal) {
    const v = await bindRequest(signal)('flint_voice_prepare_model', { modelId, downloadSource });
    return isPreparation(v) ? preparationDTO(v) : invalid();
  },
  async cancelDownload(modelId: string, signal?: AbortSignal) {
    if (await bindRequest(signal)('flint_voice_cancel_download', { modelId }) !== null) invalid();
  },
  async removeModel(modelId: string, signal?: AbortSignal) {
    if (await bindRequest(signal)('flint_voice_remove_model', { modelId }) !== null) invalid();
  },
  async transcribe(input: VoiceTranscribeRequest, signal?: AbortSignal): Promise<VoiceTranscribeResponse> {
    const { wavBase64, provider, modelId, language } = input;
    if (!string(wavBase64) || !wavBase64.length || wavBase64.length > 12 * 1024 * 1024) throw new Error('invalid-audio-size-limit');
    if (provider !== 'local' && provider !== 'cloud' && provider !== 'gemini') throw new Error('Invalid voice provider');
    const v = await bindRequest(signal)('flint_voice_transcribe', { wavBase64, provider, modelId, language }, { timeoutMs: 120_000 });
    if (!object(v) || !string(v.text) || !number(v.audioSeconds) || !number(v.inferenceSeconds) ||
      !string(v.provider) || v.provider !== provider || !string(v.modelId) || !v.modelId.trim() || (modelId?.trim() && v.modelId !== modelId.trim())) return invalid();
    return { text: v.text, audioSeconds: v.audioSeconds, inferenceSeconds: v.inferenceSeconds, provider: v.provider, modelId: v.modelId };
  },
  async testCloud(profile: VoiceCloudProfile, signal?: AbortSignal): Promise<VoiceCloudTestResponse> {
    const request = bindRequest(signal);
    const args = cloudArgs(profile, await readRaw(request));
    if (!args.apiKey) throw new Error('Cloud API key required');
    const v = await request('flint_voice_test_cloud', args);
    if (!object(v) || !bool(v.success) || !uint(v.elapsedMs) || !string(v.message)) return invalid();
    // 404 on /models proves only reachability. Match this daemon's positive
    // probe receipts; an arbitrary "success" message is not a verified login.
    const reachableOnly = v.success && args.provider === 'cloud' && v.message === 'Endpoint reachable (provider does not expose /models)';
    if (v.success && !reachableOnly) {
      const prefix = args.provider === 'cloud' ? 'Connected (HTTP ' : 'Gemini API connected (' + args.modelId + ', HTTP ';
      if (!v.message.startsWith(prefix) || !/^2[0-9]{2}\)$/.test(v.message.slice(prefix.length))) return invalid();
    }
    return { success: v.success, elapsedMs: v.elapsedMs, reachableOnly };
  },
  async correct(input: VoiceCorrectRequest, signal?: AbortSignal): Promise<VoiceCorrectResponse> {
    const { text, modelId, timeoutMs } = input;
    if (timeoutMs !== undefined && (!uint(timeoutMs) || timeoutMs === 0)) throw new Error('Invalid correction timeout');
    // Keep the legacy wire field. The vocabulary-rules daemon ignores it, so enforce the deadline here too.
    const v = await bindRequest(signal)('flint_voice_correct', { text, modelId, timeoutMs },
      { timeoutMs: Math.min(timeoutMs ?? 15_000, 15_000) });
    if (!object(v) || !string(v.text) || v.modelName !== (modelId?.trim() || 'vocabulary-rules') ||
      !uint(v.elapsedMs) || !Array.isArray(v.changes)) return invalid();
    const changes = v.changes.map((c: unknown) => object(c) && string(c.from) && string(c.to) && bool(c.inVocabulary)
      ? { from: c.from, to: c.to, inVocabulary: c.inVocabulary } : invalid());
    return { text: v.text, changes, elapsedMs: v.elapsedMs, modelName: v.modelName };
  },
  async listVocabulary(signal?: AbortSignal) {
    return vocabularyDTO(await bindRequest(signal)('flint_voice_vocab_list', {}, read));
  },
  async addVocabulary(entries: VoiceVocabularyInput[], signal?: AbortSignal): Promise<VoiceVocabAddResponse> {
    const v = await bindRequest(signal)('flint_voice_vocab_add', {
      entries: entries.map(({ term, aliases = [], source = 'manual' }) => ({ term, aliases, source })),
    });
    return object(v) && uint(v.added) && uint(v.merged)
      ? { vocabulary: vocabularyDTO(v.vocabulary), added: v.added, merged: v.merged } : invalid();
  },
  async removeVocabulary(term: string, signal?: AbortSignal) {
    return vocabularyDTO(await bindRequest(signal)('flint_voice_vocab_remove', { term }));
  },
  async scanWorkspace(workspacePath: string, limit = 24, signal?: AbortSignal) {
    if (!workspacePath.trim()) throw new Error('Local workspace required');
    const v = await bindRequest(signal)('flint_voice_vocab_scan_workspace', { workspacePath, limit }, read);
    return object(v) && strings(v.terms) ? v.terms : invalid();
  },
};
export type VoiceDomain = typeof voiceDomain;
