import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  voiceInputAPI,
  type VoiceCatalogResponse,
  type VoiceLocalModelStatus,
  type VoiceVocabularyEntry,
} from '@/infrastructure/api/service-api/VoiceInputAPI';
import { aiExperienceConfigService } from '@/infrastructure/config/services/AIExperienceConfigService';
import type { VoiceInputSettings } from '@/infrastructure/config/types';
import { useWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { createLogger } from '@/shared/utils/logger';
import { setVoiceShortcutCaptureActive } from '@/flow_chat/features/voiceInput/shortcutGesture';

const log = createLogger('useVoiceSettings');

export const DEFAULT_VOICE_INPUT: Required<VoiceInputSettings> = {
  enabled: true,
  provider: 'local',
  model_id: 'sensevoice-small-int8',
  default_language: 'auto',
  max_recording_seconds: 60,
  microphone_device_id: '',
  download_source: 'auto',
  shortcut_code: 'ControlRight',
  cloud_base_url: 'https://api.siliconflow.cn/v1',
  cloud_api_key: '',
  cloud_model_id: 'FunAudioLLM/SenseVoiceSmall',
  correction_enabled: true,
  correction_model_id: '',
};

export type VoiceProvider = 'local' | 'gemini' | 'cloud';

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

export interface CloudTestState {
  status: 'idle' | 'testing' | 'ok' | 'error';
  message?: string;
  elapsedMs?: number;
}

export interface VocabFeedback {
  tone: 'ok' | 'err' | 'muted';
  text: string;
}

/** Shared voice configuration, catalog polling, shortcut capture, cloud test and vocabulary state for v2/media. */
export function useVoiceSettings() {
  const { currentWorkspace, openedWorkspacesList } = useWorkspaceContext();
  const [config, setConfig] = useState<Required<VoiceInputSettings>>(DEFAULT_VOICE_INPUT);
  const [readState, setReadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [catalog, setCatalog] = useState<VoiceCatalogResponse | null>(null);
  const [catalogState, setCatalogState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [devices, setDevices] = useState<Array<{ deviceId: string; label: string }>>([]);
  const [vocabTerms, setVocabTerms] = useState<VoiceVocabularyEntry[]>([]);
  const [vocabState, setVocabState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [capturingShortcut, setCapturingShortcut] = useState(false);
  const [cloudTest, setCloudTest] = useState<CloudTestState>({ status: 'idle' });
  const [modelErrors, setModelErrors] = useState<Record<string, string>>({});
  const [scanningWorkspace, setScanningWorkspace] = useState(false);
  const readId = useRef(0);
  const configRef = useRef(config);
  configRef.current = config;

  const refreshCatalog = useCallback(async (silent = false) => {
    if (!silent) setCatalogState('loading');
    try {
      setCatalog(await voiceInputAPI.getCatalog());
      setCatalogState('ready');
    } catch (error) {
      log.warn('Failed to fetch voice catalog', error);
      if (!silent) setCatalogState('error');
    }
  }, []);

  const refreshVocabulary = useCallback(async () => {
    setVocabState('loading');
    try {
      const snap = await voiceInputAPI.listVocabulary();
      setVocabTerms(snap.terms);
      setVocabState('ready');
    } catch (error) {
      log.warn('Failed to load voice vocabulary', error);
      setVocabState('error');
    }
  }, []);

  const reloadConfig = useCallback(async (forceRefresh = true) => {
    const id = ++readId.current;
    const scope = getActiveSurfaceScope();
    setReadState('loading');
    try {
      const exp = await aiExperienceConfigService.getSettingsAsync({ forceRefresh, requireLoaded: true });
      if (id !== readId.current || !scope.isCurrent()) return;
      setConfig({ ...DEFAULT_VOICE_INPUT, ...exp.voice_input });
      setReadState('ready');
    } catch (error) {
      if (id !== readId.current || !scope.isCurrent()) return;
      log.warn('Failed to load voice input config', error);
      setReadState('error');
    }
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      await reloadConfig(false);
      if (active) await Promise.all([refreshCatalog(), refreshVocabulary()]);
      if (active && typeof navigator !== 'undefined' && navigator.mediaDevices?.enumerateDevices) {
        try {
          const all = await navigator.mediaDevices.enumerateDevices();
          const mics = all
            .filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default')
            .map((d, idx) => ({ deviceId: d.deviceId, label: d.label || `Mic ${idx + 1}` }));
          if (active) setDevices(mics);
        } catch {
          // Ignore device enumeration errors prior to mic permission.
        }
      }
    })();
    return () => {
      active = false;
      readId.current += 1;
    };
  }, [reloadConfig, refreshCatalog, refreshVocabulary]);

  const hasActiveDownload = useMemo(() => Boolean(
    catalog?.models.some(m => m.preparation.phase === 'downloading' || m.preparation.phase === 'verifying'),
  ), [catalog]);

  useEffect(() => {
    if (!hasActiveDownload) return;
    const timer = window.setInterval(() => { void refreshCatalog(true); }, 500);
    return () => window.clearInterval(timer);
  }, [hasActiveDownload, refreshCatalog]);

  const updateConfig = useCallback(async (patch: Partial<VoiceInputSettings>) => {
    if (readState !== 'ready') return;
    const prev = configRef.current;
    const normalizedPatch: Partial<VoiceInputSettings> = {
      ...patch,
      ...(patch.max_recording_seconds !== undefined
        ? { max_recording_seconds: clampVoiceSeconds(Number(patch.max_recording_seconds)) }
        : {}),
    };
    const next: Required<VoiceInputSettings> = { ...prev, ...normalizedPatch };
    setConfig(next);
    try {
      await aiExperienceConfigService.saveSettings({ voice_input: normalizedPatch });
    } catch (error) {
      log.error('Failed to save voice_input config', error);
      setConfig(prev);
      throw error;
    }
  }, [readState]);

  useEffect(() => {
    if (!capturingShortcut) return;
    setVoiceShortcutCaptureActive(true);
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const captured = normalizeVoiceShortcutEvent(event);
      setCapturingShortcut(false);
      if (captured) void updateConfig({ shortcut_code: captured }).catch(() => undefined);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      setVoiceShortcutCaptureActive(false);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [capturingShortcut, updateConfig]);

  const activeProvider: VoiceProvider = config.provider === 'gemini'
    ? 'gemini'
    : config.provider === 'cloud'
      ? 'cloud'
      : 'local';

  const switchProvider = useCallback(async (next: VoiceProvider) => {
    setCloudTest({ status: 'idle' });
    const cur = configRef.current;
    if (next === 'gemini') {
      const isDefaultOpenAi = !cur.cloud_base_url
        || cur.cloud_base_url.includes('siliconflow')
        || cur.cloud_base_url.includes('groq.com')
        || cur.cloud_base_url.includes('api.openai.com')
        || cur.cloud_base_url.includes('dashscope')
        || cur.cloud_base_url.includes('maas.aliyuncs.com');
      const isNonGeminiModel = !cur.cloud_model_id || !cur.cloud_model_id.includes('gemini');
      await updateConfig({
        provider: 'gemini',
        ...(isDefaultOpenAi ? { cloud_base_url: 'https://generativelanguage.googleapis.com' } : {}),
        ...(isNonGeminiModel ? { cloud_model_id: 'gemini-flash-lite-latest' } : {}),
      });
      return;
    }
    if (next === 'cloud') {
      const isGeminiUrl = cur.cloud_base_url.includes('generativelanguage.googleapis.com');
      const isGeminiModel = cur.cloud_model_id.includes('gemini');
      await updateConfig({
        provider: 'cloud',
        ...(isGeminiUrl ? { cloud_base_url: 'https://api.siliconflow.cn/v1' } : {}),
        ...(isGeminiModel ? { cloud_model_id: 'FunAudioLLM/SenseVoiceSmall' } : {}),
      });
      return;
    }
    await updateConfig({ provider: 'local' });
  }, [updateConfig]);

  const prepareModel = useCallback(async (model: VoiceLocalModelStatus) => {
    setModelErrors(prev => { const next = { ...prev }; delete next[model.id]; return next; });
    try {
      await voiceInputAPI.prepareModel(model.id, configRef.current.download_source);
      await refreshCatalog();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      log.error('Failed to start voice model preparation', error);
      setModelErrors(prev => ({ ...prev, [model.id]: msg }));
    }
  }, [refreshCatalog]);

  const cancelModelDownload = useCallback(async (modelId: string) => {
    setModelErrors(prev => { const next = { ...prev }; delete next[modelId]; return next; });
    try {
      await voiceInputAPI.cancelDownload(modelId);
      await refreshCatalog(true);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      log.warn('Failed to cancel voice model download', error);
      setModelErrors(prev => ({ ...prev, [modelId]: msg }));
    }
  }, [refreshCatalog]);

  const removeModel = useCallback(async (model: VoiceLocalModelStatus) => {
    setModelErrors(prev => { const next = { ...prev }; delete next[model.id]; return next; });
    try {
      await voiceInputAPI.removeModel(model.id);
      await refreshCatalog();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      log.error('Failed to remove voice model', error);
      setModelErrors(prev => ({ ...prev, [model.id]: msg }));
    }
  }, [refreshCatalog]);

  const testCloud = useCallback(async () => {
    const cur = configRef.current;
    setCloudTest({ status: 'testing' });
    try {
      const res = await voiceInputAPI.testCloudConnection(
        cur.cloud_base_url,
        cur.cloud_api_key,
        { provider: cur.provider, modelId: cur.cloud_model_id },
      );
      setCloudTest(res.success
        ? { status: 'ok', message: res.message, elapsedMs: res.elapsedMs }
        : { status: 'error', message: res.message });
    } catch (error) {
      setCloudTest({ status: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }, []);

  const addVocab = useCallback(async (rawTerm: string, rawAliases: string) => {
    const term = rawTerm.trim();
    if (!term) return null;
    const aliases = rawAliases.split(/[,，、/]/).map(s => s.trim()).filter(Boolean);
    const res = await voiceInputAPI.addVocabularyEntries([{ term, aliases, source: 'manual' }]);
    setVocabTerms(res.vocabulary.terms);
    return { term, added: res.added };
  }, []);

  const removeVocab = useCallback(async (term: string) => {
    const snap = await voiceInputAPI.removeVocabularyTerm(term);
    setVocabTerms(snap.terms);
  }, []);

  const scanWorkspaceTerms = useCallback(async (): Promise<{ kind: 'no-ws' | 'empty' | 'all-present' | 'imported'; count: number }> => {
    const wsPath = currentWorkspace?.rootPath || openedWorkspacesList[0]?.rootPath;
    if (!wsPath) return { kind: 'no-ws', count: 0 };
    setScanningWorkspace(true);
    try {
      const candidates = await voiceInputAPI.scanWorkspaceTerms(wsPath, 20);
      if (candidates.length === 0) return { kind: 'empty', count: 0 };
      const res = await voiceInputAPI.addVocabularyEntries(
        candidates.map(term => ({ term, aliases: [], source: 'workspace' })),
      );
      setVocabTerms(res.vocabulary.terms);
      return res.added > 0 ? { kind: 'imported', count: res.added } : { kind: 'all-present', count: 0 };
    } finally {
      setScanningWorkspace(false);
    }
  }, [currentWorkspace?.rootPath, openedWorkspacesList]);

  const selectedLocalModel = useMemo(
    () => catalog?.models.find(m => m.id === config.model_id) ?? catalog?.models[0] ?? null,
    [catalog, config.model_id],
  );

  return {
    config,
    readState,
    catalog, catalogState, devices, vocabTerms, vocabState,
    refreshCatalog, refreshVocabulary,
    activeProvider, selectedLocalModel, capturingShortcut, setCapturingShortcut,
    cloudTest, setCloudTest, modelErrors, setModelErrors, scanningWorkspace,
    reloadConfig, updateConfig, switchProvider, prepareModel,
    cancelModelDownload, removeModel, testCloud, addVocab, removeVocab, scanWorkspaceTerms,
  };
}

export type VoiceSettingsController = ReturnType<typeof useVoiceSettings>;
