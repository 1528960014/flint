import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { aiApi } from '@/infrastructure/api';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import type { AIModelConfig, VoiceInputSettings } from '@/infrastructure/config/types';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { readProviderVoiceFields } from './voiceHelpers';
import type { VoiceSettingsController } from './useVoiceSettings';

export interface ReusableProvider {
  key: string;
  label: string;
  baseUrl: string;
  apiKey: string;
}

export interface CloudDraft {
  apiKey: string;
  baseUrl: string;
  modelId: string;
}

const GEMINI_MATCH_RE = /gemini/i;
const STT_MATCH_RE = /whisper|transcribe|sensevoice|asr|audio|stt|paraformer|funaudio/i;

export function rankVoiceModels(ids: string[], isGemini: boolean): string[] {
  const unique = Array.from(new Set(ids.map(id => id.trim()).filter(Boolean)));
  const pattern = isGemini ? GEMINI_MATCH_RE : STT_MATCH_RE;
  return unique.sort((a, b) => Number(pattern.test(b)) - Number(pattern.test(a)));
}

export function dedupeProviders(models: AIModelConfig[]): ReusableProvider[] {
  const seen = new Map<string, ReusableProvider>();
  for (const item of models) {
    const baseUrl = (item.base_url ?? '').trim();
    if (!baseUrl) continue;
    const key = baseUrl.replace(/\/+$/, '').toLowerCase();
    const existing = seen.get(key);
    const apiKey = (item.api_key ?? '').trim();
    if (existing) {
      if (!existing.apiKey && apiKey) existing.apiKey = apiKey;
      continue;
    }
    const labelName = item.name?.split(' - ')[0]?.trim() || item.provider || baseUrl;
    let host = baseUrl;
    try { host = new URL(baseUrl).host; } catch { /* keep raw */ }
    seen.set(key, { key, label: `${labelName} (${host})`, baseUrl, apiKey });
  }
  return Array.from(seen.values());
}

function toSettingsPatch(draft: CloudDraft, cur: CloudDraft, isGemini: boolean, override?: Partial<CloudDraft>): Partial<VoiceInputSettings> {
  const patch: Partial<VoiceInputSettings> = {};
  if (override?.apiKey !== undefined || draft.apiKey !== cur.apiKey.trim()) {
    if (isGemini) patch.gemini_api_key = draft.apiKey;
    else patch.cloud_api_key = draft.apiKey;
  }
  if (override?.baseUrl !== undefined || draft.baseUrl !== cur.baseUrl.trim()) {
    if (isGemini) patch.gemini_base_url = draft.baseUrl;
    else patch.cloud_base_url = draft.baseUrl;
  }
  if (override?.modelId !== undefined || draft.modelId !== cur.modelId.trim()) {
    if (isGemini) patch.gemini_model_id = draft.modelId;
    else patch.cloud_model_id = draft.modelId;
  }
  return patch;
}

/** Race-free draft, preset, provider-import, remote-model-fetch & connectivity-test controller for VoiceCloudSubPage. */
export function useVoiceCloudDraft(
  voice: VoiceSettingsController,
  messages: { saveFailed: string; fetchNeedUrl: string },
) {
  const { config, readState, activeProvider, setCloudTest, updateConfig, testCloud } = voice;
  const isGemini = activeProvider === 'gemini';
  const savedFields = useMemo(() => readProviderVoiceFields(config, isGemini), [config, isGemini]);

  const [providers, setProviders] = useState<ReusableProvider[]>([]);
  const [selectedProviderKey, setSelectedProviderKey] = useState('');
  const [draft, setDraft] = useState<CloudDraft>(savedFields);
  const [saving, setSaving] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState('');
  const [fetching, setFetching] = useState(false);
  const [fetchState, setFetchState] = useState<'idle' | 'ok' | 'empty' | 'error'>('idle');
  const [fetchError, setFetchError] = useState('');
  const [remoteModels, setRemoteModels] = useState<string[]>([]);

  const mountedRef = useRef(true);
  const draftRef = useRef<CloudDraft>(draft);
  const draftSeqRef = useRef(0);
  const dirtyRef = useRef(false);
  const fetchSeqRef = useRef(0);
  const testSeqRef = useRef(0);
  const savedFieldsRef = useRef(savedFields);
  savedFieldsRef.current = savedFields;
  const isGeminiRef = useRef(isGemini);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      fetchSeqRef.current += 1;
      testSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const switchedProvider = isGeminiRef.current !== isGemini;
    isGeminiRef.current = isGemini;
    if (switchedProvider) {
      dirtyRef.current = false;
      draftSeqRef.current += 1;
      fetchSeqRef.current += 1;
      testSeqRef.current += 1;
      setSelectedProviderKey('');
      setRemoteModels([]);
      setFetchState('idle');
      setFetchError('');
      setSaveState('idle');
      setSaveError('');
      draftRef.current = savedFields;
      setDraft(savedFields);
      return;
    }
    if (readState !== 'ready' || dirtyRef.current) return;
    draftRef.current = savedFields;
    setDraft(savedFields);
  }, [isGemini, readState, savedFields]);

  useEffect(() => {
    if (saveState !== 'saved') return;
    const timer = window.setTimeout(() => setSaveState('idle'), 2000);
    return () => window.clearTimeout(timer);
  }, [saveState]);

  useEffect(() => {
    let active = true;
    void configManager.getConfig<AIModelConfig[]>('ai.models')
      .then(list => { if (active && Array.isArray(list)) setProviders(dedupeProviders(list)); })
      .catch(() => { if (active) setProviders([]); });
    return () => { active = false; };
  }, []);

  const providerOptions = useMemo(
    () => providers.map(item => ({ value: item.key, label: item.label })),
    [providers],
  );

  const editField = (field: keyof CloudDraft, value: string) => {
    const next: CloudDraft = { ...draftRef.current, [field]: value };
    draftRef.current = next;
    draftSeqRef.current += 1;
    dirtyRef.current = true;
    setDraft(next);
    setSaveState('idle');
    setSaveError('');
  };

  const commitDraft = useCallback(async (override?: Partial<CloudDraft>): Promise<CloudDraft> => {
    const commitSeq = override ? ++draftSeqRef.current : draftSeqRef.current;
    const merged: CloudDraft = { ...draftRef.current, ...override };
    const normalized: CloudDraft = {
      apiKey: merged.apiKey.trim(),
      baseUrl: merged.baseUrl.trim(),
      modelId: merged.modelId.trim(),
    };
    draftRef.current = normalized;
    setDraft(normalized);

    const patch = toSettingsPatch(normalized, savedFieldsRef.current, isGeminiRef.current, override);
    if (Object.keys(patch).length === 0) {
      if (draftSeqRef.current === commitSeq) dirtyRef.current = false;
      return normalized;
    }

    setSaving(true);
    setSaveState('idle');
    setSaveError('');
    try {
      await updateConfig(patch);
      // Never clear dirtyRef if the user typed a newer edit while the save was in flight.
      if (draftSeqRef.current === commitSeq) dirtyRef.current = false;
      if (mountedRef.current) setSaveState('saved');
      return normalized;
    } catch (error) {
      if (mountedRef.current) {
        setSaveState('error');
        setSaveError(error instanceof Error && error.message ? error.message : messages.saveFailed);
      }
      throw error;
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [messages.saveFailed, updateConfig]);

  const isDirty = draft.apiKey.trim() !== savedFields.apiKey.trim()
    || draft.baseUrl.trim() !== savedFields.baseUrl.trim()
    || draft.modelId.trim() !== savedFields.modelId.trim();

  const resetFetch = () => {
    fetchSeqRef.current += 1;
    setRemoteModels([]);
    setFetchState('idle');
    setFetchError('');
  };

  const applyPreset = (baseUrl: string, modelId: string) => {
    setSelectedProviderKey('');
    setCloudTest({ status: 'idle' });
    resetFetch();
    void commitDraft({ baseUrl, modelId }).catch(() => undefined);
  };

  const importProviderCredentials = (key: string) => {
    const found = providers.find(item => item.key === key);
    if (!found) return;
    setSelectedProviderKey(key);
    setCloudTest({ status: 'idle' });
    resetFetch();
    // Always overwrite apiKey (even when empty) so the previous provider's key never leaks.
    void commitDraft({ baseUrl: found.baseUrl, apiKey: found.apiKey }).catch(() => undefined);
  };

  const fetchRemoteModels = async () => {
    const seq = ++fetchSeqRef.current;
    const scope = getActiveSurfaceScope();
    const live: CloudDraft = {
      apiKey: draftRef.current.apiKey.trim(),
      baseUrl: draftRef.current.baseUrl.trim(),
      modelId: draftRef.current.modelId.trim(),
    };
    if (!live.baseUrl) {
      setFetchState('error');
      setFetchError(messages.fetchNeedUrl);
      return;
    }
    setFetching(true);
    setFetchState('idle');
    setFetchError('');
    try {
      if (dirtyRef.current) {
        try {
          await commitDraft();
        } catch {
          return;
        }
      }
      if (!mountedRef.current || seq !== fetchSeqRef.current || !scope.isCurrent()) return;
      const normalizedBaseUrl = isGemini
        ? live.baseUrl
        : live.baseUrl.replace(/\/+$/, '').replace(/\/(chat\/completions|audio\/transcriptions)$/i, '');
      const list = await aiApi.listModelsByConfig({
        base_url: normalizedBaseUrl,
        api_key: live.apiKey,
        provider: isGemini ? 'gemini' : 'openai',
      });
      if (!mountedRef.current || seq !== fetchSeqRef.current || !scope.isCurrent()) return;
      const ranked = rankVoiceModels(list.map(item => item.id), isGemini);
      setRemoteModels(ranked);
      setFetchState(ranked.length > 0 ? 'ok' : 'empty');
    } catch (error) {
      if (!mountedRef.current || seq !== fetchSeqRef.current || !scope.isCurrent()) return;
      setRemoteModels([]);
      setFetchState('error');
      setFetchError(error instanceof Error ? error.message : String(error));
    } finally {
      if (mountedRef.current && seq === fetchSeqRef.current) setFetching(false);
    }
  };

  const handleTestCloud = async () => {
    const seq = ++testSeqRef.current;
    const live: CloudDraft = {
      apiKey: draftRef.current.apiKey.trim(),
      baseUrl: draftRef.current.baseUrl.trim(),
      modelId: draftRef.current.modelId.trim(),
    };
    if (dirtyRef.current) {
      try {
        await commitDraft();
      } catch {
        return;
      }
    }
    if (!mountedRef.current || seq !== testSeqRef.current) return;
    await testCloud(live);
  };

  const pickModel = (id: string) => {
    setCloudTest({ status: 'idle' });
    void commitDraft({ modelId: id }).catch(() => undefined);
  };

  const handleInputBlur = () => {
    if (dirtyRef.current) void commitDraft().catch(() => undefined);
  };

  return {
    isGemini, draft, isDirty, saving, saveState, saveError,
    providerOptions, selectedProviderKey, fetching, fetchState, fetchError, remoteModels,
    editField, commitDraft, applyPreset, importProviderCredentials,
    fetchRemoteModels, handleTestCloud, pickModel, handleInputBlur,
  };
}
