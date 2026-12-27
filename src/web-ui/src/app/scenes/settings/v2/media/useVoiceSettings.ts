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
import {
  clampVoiceSeconds,
  DEFAULT_VOICE_INPUT,
  formatVoiceMegabytes,
  isRemoteWorkspace,
  listAudioInputDevices,
  mergeVoiceInputConfig,
  modelProgressPercent,
  normalizeVoiceShortcutEvent,
  readProviderVoiceFields,
  rollbackVoiceFields,
  type CloudTestState,
  type VocabFeedback,
  type VoiceProvider,
} from './voiceHelpers';

export {
  clampVoiceSeconds,
  DEFAULT_VOICE_INPUT,
  formatVoiceMegabytes,
  modelProgressPercent,
  normalizeVoiceShortcutEvent,
  type CloudTestState,
  type VocabFeedback,
  type VoiceProvider,
};

const log = createLogger('useVoiceSettings');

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
  const [shortcutCaptureHint, setShortcutCaptureHint] = useState<string | null>(null);
  const [shortcutCaptureError, setShortcutCaptureError] = useState<string | null>(null);
  const [cloudTest, setCloudTest] = useState<CloudTestState>({ status: 'idle' });
  const [modelErrors, setModelErrors] = useState<Record<string, string>>({});
  const [modelBusy, setModelBusy] = useState<Record<string, boolean>>({});
  const [scanningWorkspace, setScanningWorkspace] = useState(false);

  const mountedRef = useRef(true);
  const readId = useRef(0);
  const catalogSeq = useRef(0);
  const vocabSeq = useRef(0);
  const cloudTestSeq = useRef(0);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const readStateRef = useRef(readState);
  readStateRef.current = readState;
  const configRef = useRef(config);
  configRef.current = config;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      readId.current += 1;
      catalogSeq.current += 1;
      vocabSeq.current += 1;
      cloudTestSeq.current += 1;
    };
  }, []);

  const refreshCatalog = useCallback(async (silent = false) => {
    const seq = ++catalogSeq.current;
    const scope = getActiveSurfaceScope();
    if (!silent && mountedRef.current) setCatalogState('loading');
    try {
      const next = await voiceInputAPI.getCatalog();
      if (!mountedRef.current || seq !== catalogSeq.current || !scope.isCurrent()) return;
      setCatalog(next);
      setCatalogState('ready');
    } catch (error) {
      if (!mountedRef.current || seq !== catalogSeq.current || !scope.isCurrent()) return;
      log.warn('Failed to fetch voice catalog', error);
      if (!silent) setCatalogState('error');
    }
  }, []);

  const refreshVocabulary = useCallback(async () => {
    const seq = ++vocabSeq.current;
    const scope = getActiveSurfaceScope();
    if (mountedRef.current) setVocabState('loading');
    try {
      const snap = await voiceInputAPI.listVocabulary();
      if (!mountedRef.current || seq !== vocabSeq.current || !scope.isCurrent()) return;
      setVocabTerms(snap.terms);
      setVocabState('ready');
    } catch (error) {
      if (!mountedRef.current || seq !== vocabSeq.current || !scope.isCurrent()) return;
      log.warn('Failed to load voice vocabulary', error);
      setVocabState('error');
    }
  }, []);

  const reloadConfig = useCallback(async (forceRefresh = true) => {
    const id = ++readId.current;
    const scope = getActiveSurfaceScope();
    if (mountedRef.current) setReadState('loading');
    try {
      const exp = await aiExperienceConfigService.getSettingsAsync({ forceRefresh, requireLoaded: true });
      if (!mountedRef.current || id !== readId.current || !scope.isCurrent()) return;
      const merged = mergeVoiceInputConfig(exp.voice_input);
      configRef.current = merged;
      setConfig(merged);
      setReadState('ready');
    } catch (error) {
      if (!mountedRef.current || id !== readId.current || !scope.isCurrent()) return;
      log.warn('Failed to load voice input config', error);
      setReadState('error');
    }
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      await reloadConfig(false);
      if (active) {
        await Promise.all([refreshCatalog(), refreshVocabulary()]);
        const mics = await listAudioInputDevices();
        if (active && mountedRef.current && mics.length > 0) setDevices(mics);
      }
    })();
    return () => { active = false; };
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
    if (readStateRef.current !== 'ready') {
      throw new Error('Voice settings are still loading');
    }
    const scope = getActiveSurfaceScope();
    const normalizedPatch: Partial<VoiceInputSettings> = {
      ...patch,
      ...(patch.max_recording_seconds !== undefined
        ? { max_recording_seconds: clampVoiceSeconds(Number(patch.max_recording_seconds)) }
        : {}),
    };
    const previousFields = new Map<keyof VoiceInputSettings, unknown>();
    for (const key of Object.keys(normalizedPatch) as Array<keyof VoiceInputSettings>) {
      previousFields.set(key, configRef.current[key]);
    }
    const optimistic: Required<VoiceInputSettings> = { ...configRef.current, ...normalizedPatch };
    configRef.current = optimistic;
    if (mountedRef.current) setConfig(optimistic);

    const task = saveQueueRef.current.then(async () => {
      scope.assertCurrent('save voice settings');
      await aiExperienceConfigService.saveSettings({ voice_input: normalizedPatch });
    });
    saveQueueRef.current = task.catch(() => undefined);

    try {
      await task;
    } catch (error) {
      log.error('Failed to save voice_input config', error);
      // Roll back only fields whose current value still matches this failed write.
      const rolledBack = rollbackVoiceFields(configRef.current, normalizedPatch, previousFields);
      configRef.current = rolledBack;
      if (mountedRef.current) setConfig(rolledBack);
      throw error;
    }
  }, []);

  useEffect(() => {
    if (!capturingShortcut) return;
    setVoiceShortcutCaptureActive(true);
    setShortcutCaptureHint(null);
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.code === 'ShiftLeft' || event.code === 'ShiftRight') {
        setShortcutCaptureHint('Shift alone cannot be bound as a dictation shortcut. Press another key or Esc to cancel.');
        return;
      }
      const captured = normalizeVoiceShortcutEvent(event);
      setCapturingShortcut(false);
      setShortcutCaptureHint(null);
      if (captured) {
        setShortcutCaptureError(null);
        void updateConfig({ shortcut_code: captured }).catch(err => {
          if (mountedRef.current) {
            setShortcutCaptureError(err instanceof Error ? err.message : String(err));
          }
        });
      }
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
    cloudTestSeq.current += 1;
    setCloudTest({ status: 'idle' });
    // Each provider owns isolated credential/endpoint/model fields; never splice them.
    await updateConfig({ provider: next });
  }, [updateConfig]);

  const runModelAction = useCallback(async (modelId: string, action: () => Promise<void>, label: string) => {
    setModelErrors(prev => { const next = { ...prev }; delete next[modelId]; return next; });
    setModelBusy(prev => ({ ...prev, [modelId]: true }));
    try {
      await action();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      log.error(`Failed to ${label} voice model`, error);
      if (mountedRef.current) setModelErrors(prev => ({ ...prev, [modelId]: msg }));
    } finally {
      if (mountedRef.current) setModelBusy(prev => { const next = { ...prev }; delete next[modelId]; return next; });
    }
  }, []);

  const prepareModel = useCallback(
    (model: VoiceLocalModelStatus) => runModelAction(model.id, async () => {
      await voiceInputAPI.prepareModel(model.id, configRef.current.download_source);
      await refreshCatalog();
    }, 'prepare'),
    [refreshCatalog, runModelAction],
  );

  const cancelModelDownload = useCallback(
    (modelId: string) => runModelAction(modelId, async () => {
      await voiceInputAPI.cancelDownload(modelId);
      await refreshCatalog(true);
    }, 'cancel'),
    [refreshCatalog, runModelAction],
  );

  const removeModel = useCallback(
    (model: VoiceLocalModelStatus) => runModelAction(model.id, async () => {
      await voiceInputAPI.removeModel(model.id);
      await refreshCatalog();
    }, 'remove'),
    [refreshCatalog, runModelAction],
  );

  const testCloud = useCallback(async (overrides?: { baseUrl?: string; apiKey?: string; modelId?: string }) => {
    const seq = ++cloudTestSeq.current;
    const scope = getActiveSurfaceScope();
    const cur = configRef.current;
    const isGemini = cur.provider === 'gemini';
    const fields = readProviderVoiceFields(cur, isGemini);
    setCloudTest({ status: 'testing' });
    try {
      const res = await voiceInputAPI.testCloudConnection(
        overrides?.baseUrl ?? fields.baseUrl,
        overrides?.apiKey ?? fields.apiKey,
        { provider: cur.provider, modelId: overrides?.modelId ?? fields.modelId },
      );
      if (!mountedRef.current || seq !== cloudTestSeq.current || !scope.isCurrent()) return;
      setCloudTest(res.success
        ? { status: 'ok', message: res.message, elapsedMs: res.elapsedMs }
        : { status: 'error', message: res.message });
    } catch (error) {
      if (!mountedRef.current || seq !== cloudTestSeq.current || !scope.isCurrent()) return;
      setCloudTest({ status: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }, []);

  const addVocab = useCallback(async (rawTerm: string, rawAliases: string) => {
    const term = rawTerm.trim();
    if (!term) return null;
    const aliases = rawAliases.split(/[,，、/]/).map(s => s.trim()).filter(Boolean);
    const res = await voiceInputAPI.addVocabularyEntries([{ term, aliases, source: 'manual' }]);
    if (mountedRef.current) setVocabTerms(res.vocabulary.terms);
    return { term, added: res.added };
  }, []);

  const removeVocab = useCallback(async (term: string) => {
    const snap = await voiceInputAPI.removeVocabularyTerm(term);
    if (mountedRef.current) setVocabTerms(snap.terms);
  }, []);

  const activeWorkspace = currentWorkspace ?? openedWorkspacesList[0];
  const isWorkspaceRemote = isRemoteWorkspace(activeWorkspace);

  const scanWorkspaceTerms = useCallback(async (): Promise<{ kind: 'no-ws' | 'remote-ws' | 'empty' | 'all-present' | 'imported'; count: number }> => {
    if (isWorkspaceRemote) return { kind: 'remote-ws', count: 0 };
    const wsPath = activeWorkspace?.rootPath;
    if (!wsPath) return { kind: 'no-ws', count: 0 };
    setScanningWorkspace(true);
    try {
      const candidates = await voiceInputAPI.scanWorkspaceTerms(wsPath, 20);
      if (candidates.length === 0) return { kind: 'empty', count: 0 };
      const res = await voiceInputAPI.addVocabularyEntries(
        candidates.map(term => ({ term, aliases: [], source: 'workspace' })),
      );
      if (mountedRef.current) setVocabTerms(res.vocabulary.terms);
      return res.added > 0 ? { kind: 'imported', count: res.added } : { kind: 'all-present', count: 0 };
    } finally {
      if (mountedRef.current) setScanningWorkspace(false);
    }
  }, [activeWorkspace?.rootPath, isWorkspaceRemote]);

  const selectedLocalModel = useMemo(
    () => catalog?.models.find(m => m.id === config.model_id) ?? catalog?.models[0] ?? null,
    [catalog, config.model_id],
  );

  return {
    config, readState, catalog, catalogState, devices, vocabTerms, vocabState,
    refreshCatalog, refreshVocabulary, activeProvider, selectedLocalModel,
    capturingShortcut, setCapturingShortcut, shortcutCaptureHint, shortcutCaptureError, setShortcutCaptureError,
    cloudTest, setCloudTest, modelErrors, setModelErrors, modelBusy,
    scanningWorkspace, isWorkspaceRemote,
    reloadConfig, updateConfig, switchProvider, prepareModel,
    cancelModelDownload, removeModel, testCloud, addVocab, removeVocab, scanWorkspaceTerms,
  };
}

export type VoiceSettingsController = ReturnType<typeof useVoiceSettings>;
