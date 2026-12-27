import { useEffect, useMemo, useState } from 'react';
import { Button, Input, Select } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { aiApi } from '@/infrastructure/api';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import type { AIModelConfig } from '@/infrastructure/config/types';
import { useBlurCommitDraft } from '../../hooks/useBlurCommitDraft';
import { SettingsPageHeader, SettingsRow, SettingsRowGroup } from '../primitives';
import { CLOUD_PRESETS, GEMINI_PRESETS, mediaCopy } from './copy';
import type { VoiceSettingsController } from './useVoiceSettings';

interface ReusableProvider {
  key: string;
  label: string;
  baseUrl: string;
  apiKey: string;
}

const GEMINI_MATCH_RE = /gemini/i;
const STT_MATCH_RE = /whisper|transcribe|sensevoice|asr|audio|stt|paraformer|funaudio/i;

function rankVoiceModels(ids: string[], isGemini: boolean): string[] {
  const unique = Array.from(new Set(ids.map(id => id.trim()).filter(Boolean)));
  const pattern = isGemini ? GEMINI_MATCH_RE : STT_MATCH_RE;
  return unique.sort((a, b) => Number(pattern.test(b)) - Number(pattern.test(a)));
}

function dedupeProviders(models: AIModelConfig[]): ReusableProvider[] {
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

interface Props {
  voice: VoiceSettingsController;
}

/** Sub-page: Gemini / OpenAI-compatible STT with provider credential reuse & remote model fetching. */
export function VoiceCloudSubPage({ voice }: Props) {
  const { i18n } = useTranslation('settings');
  const copy = mediaCopy(i18n?.language);
  const { config, activeProvider, cloudTest, setCloudTest, updateConfig, testCloud } = voice;
  const isGemini = activeProvider === 'gemini';
  const presets = isGemini ? GEMINI_PRESETS : CLOUD_PRESETS;

  const [providers, setProviders] = useState<ReusableProvider[]>([]);
  const [selectedProviderKey, setSelectedProviderKey] = useState('');
  const [fetching, setFetching] = useState(false);
  const [fetchState, setFetchState] = useState<'idle' | 'ok' | 'empty' | 'error'>('idle');
  const [fetchError, setFetchError] = useState('');
  const [remoteModels, setRemoteModels] = useState<string[]>([]);

  useEffect(() => {
    let active = true;
    void configManager.getConfig<AIModelConfig[]>('ai.models')
      .then(list => { if (active && Array.isArray(list)) setProviders(dedupeProviders(list)); })
      .catch(() => { if (active) setProviders([]); });
    return () => { active = false; };
  }, []);

  const keyDraft = useBlurCommitDraft({
    value: config.cloud_api_key,
    onCommit: text => updateConfig({ cloud_api_key: text.trim() }),
  });
  const baseUrlDraft = useBlurCommitDraft({
    value: config.cloud_base_url,
    onCommit: text => updateConfig({ cloud_base_url: text.trim() }),
  });
  const modelIdDraft = useBlurCommitDraft({
    value: config.cloud_model_id,
    onCommit: text => updateConfig({ cloud_model_id: text.trim() }),
  });

  const providerOptions = useMemo(
    () => providers.map(item => ({ value: item.key, label: item.label })),
    [providers],
  );

  const resetFetch = () => {
    setRemoteModels([]);
    setFetchState('idle');
    setFetchError('');
  };

  const applyPreset = (baseUrl: string, modelId: string) => {
    setCloudTest({ status: 'idle' });
    resetFetch();
    void updateConfig({ cloud_base_url: baseUrl, cloud_model_id: modelId }).catch(() => undefined);
  };

  const importProviderCredentials = (key: string) => {
    const found = providers.find(item => item.key === key);
    if (!found) return;
    setSelectedProviderKey(key);
    setCloudTest({ status: 'idle' });
    resetFetch();
    void updateConfig({
      cloud_base_url: found.baseUrl,
      ...(found.apiKey ? { cloud_api_key: found.apiKey } : {}),
    }).catch(() => undefined);
  };

  const fetchRemoteModels = async () => {
    if (fetching) return;
    const baseUrl = config.cloud_base_url.trim();
    if (!baseUrl) {
      setFetchState('error');
      setFetchError(copy.fetchNeedUrl);
      return;
    }
    setFetching(true);
    setFetchState('idle');
    setFetchError('');
    try {
      const normalizedBaseUrl = isGemini
        ? baseUrl
        : baseUrl.replace(/\/+$/, '').replace(/\/(chat\/completions|audio\/transcriptions)$/i, '');
      const list = await aiApi.listModelsByConfig({
        base_url: normalizedBaseUrl,
        api_key: config.cloud_api_key.trim(),
        provider: isGemini ? 'gemini' : 'openai',
      });
      const ranked = rankVoiceModels(list.map(item => item.id), isGemini);
      setRemoteModels(ranked);
      setFetchState(ranked.length > 0 ? 'ok' : 'empty');
    } catch (error) {
      setRemoteModels([]);
      setFetchState('error');
      setFetchError(error instanceof Error ? error.message : String(error));
    } finally {
      setFetching(false);
    }
  };

  const pickModel = (id: string) => {
    setCloudTest({ status: 'idle' });
    void updateConfig({ cloud_model_id: id }).catch(() => undefined);
  };

  return (
    <div className="sv-sheet" data-settings-v2-subpage="voice-cloud" data-testid="voice-cloud-subpage"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader
        title={isGemini ? copy.geminiCloudTitle : copy.cloudSttTitle}
        actions={
          <Button
            size="sm"
            variant="outline"
            loading={cloudTest.status === 'testing'}
            disabled={cloudTest.status === 'testing'}
            onClick={() => void testCloud()}
          >
            {cloudTest.status === 'testing' ? copy.testing : copy.testConnection}
          </Button>
        }
      />

      <div className="sv-voice-presets" role="group" aria-label={copy.presetsTitle}>
        {presets.map(preset => {
          const matched = config.cloud_base_url.trim() === preset.baseUrl
            && config.cloud_model_id.trim() === preset.modelId;
          return (
            <Button
              key={preset.id}
              size="sm"
              variant={matched ? 'primary' : 'outline'}
              aria-pressed={matched}
              onClick={() => applyPreset(preset.baseUrl, preset.modelId)}
            >
              {preset.label}
            </Button>
          );
        })}
      </div>

      <SettingsRowGroup title={copy.cloudGroup}>
        <SettingsRow
          id="media.cloudImport"
          title={copy.importProvider}
          description={providerOptions.length > 0 ? copy.importProviderDesc : copy.importProviderEmpty}
          width="choice"
        >
          <Select
            size="sm"
            aria-label={copy.importProvider}
            value={selectedProviderKey}
            placeholder={copy.importProviderPlaceholder}
            disabled={providerOptions.length === 0}
            options={providerOptions}
            onValueChange={val => importProviderCredentials(String(Array.isArray(val) ? val[0] : val))}
          />
        </SettingsRow>

        <SettingsRow
          id="media.cloudApiKey"
          title={isGemini ? copy.apiKeyGemini : copy.apiKeyCloud}
          description={isGemini ? copy.apiKeyGeminiDesc : copy.apiKeyCloudDesc}
          width="input"
          feedback={{ saved: keyDraft.saved, pending: keyDraft.pending, error: keyDraft.error, retry: keyDraft.retry }}
        >
          <Input
            {...keyDraft.inputProps}
            size="sm"
            type="password"
            aria-label={isGemini ? copy.apiKeyGemini : copy.apiKeyCloud}
            placeholder={isGemini ? 'AQ... / AIzaSy...' : 'sk-...'}
            disabled={keyDraft.pending}
          />
        </SettingsRow>

        <SettingsRow
          id="media.cloudBaseUrl"
          title={isGemini ? copy.baseUrlGemini : copy.baseUrlCloud}
          description={isGemini ? copy.baseUrlGeminiDesc : copy.baseUrlCloudDesc}
          width="input"
          feedback={{ saved: baseUrlDraft.saved, pending: baseUrlDraft.pending, error: baseUrlDraft.error, retry: baseUrlDraft.retry }}
        >
          <Input
            {...baseUrlDraft.inputProps}
            size="sm"
            aria-label={isGemini ? copy.baseUrlGemini : copy.baseUrlCloud}
            placeholder={isGemini ? 'https://generativelanguage.googleapis.com' : 'https://api.siliconflow.cn/v1'}
            disabled={baseUrlDraft.pending}
          />
        </SettingsRow>

        <SettingsRow
          id="media.cloudModelId"
          title={isGemini ? copy.modelIdGemini : copy.modelIdCloud}
          description={isGemini ? copy.modelIdGeminiDesc : undefined}
          width="input"
          feedback={{ saved: modelIdDraft.saved, pending: modelIdDraft.pending, error: modelIdDraft.error, retry: modelIdDraft.retry }}
        >
          <div className="sv-voice-fetch-row">
            <Input
              {...modelIdDraft.inputProps}
              size="sm"
              aria-label={isGemini ? copy.modelIdGemini : copy.modelIdCloud}
              placeholder={isGemini ? 'gemini-flash-lite-latest' : 'FunAudioLLM/SenseVoiceSmall'}
              disabled={modelIdDraft.pending}
            />
            <Button
              size="sm"
              variant="outline"
              loading={fetching}
              disabled={fetching || !config.cloud_base_url.trim()}
              onClick={() => void fetchRemoteModels()}
            >
              {fetching ? copy.fetchingModels : copy.fetchModels}
            </Button>
          </div>
        </SettingsRow>

        {(fetchState === 'ok' || fetchState === 'empty' || fetchState === 'error') && (
          <SettingsRow id="media.cloudModels" title={copy.fetchModels} width="block">
            {fetchState === 'error' && (
              <span className="sv-voice-status sv-voice-status--err" role="alert">
                {copy.fetchFailed(fetchError)}
              </span>
            )}
            {fetchState === 'empty' && (
              <span className="sv-voice-status sv-voice-status--muted" role="status">
                {copy.fetchEmpty}
              </span>
            )}
            {fetchState === 'ok' && (
              <>
                <span className="sv-voice-status sv-voice-status--muted" role="status">
                  {copy.fetchHint(remoteModels.length)}
                </span>
                <div className="sv-voice-model-chips" data-testid="voice-remote-models">
                  {remoteModels.map(id => {
                    const active = config.cloud_model_id.trim() === id;
                    return (
                      <Button
                        key={id}
                        size="sm"
                        variant={active ? 'primary' : 'outline'}
                        aria-pressed={active}
                        onClick={() => pickModel(id)}
                      >
                        {id}
                      </Button>
                    );
                  })}
                </div>
              </>
            )}
          </SettingsRow>
        )}

        {cloudTest.status === 'ok' && (
          <SettingsRow id="media.cloudTestResult" title={copy.testConnection} width="block">
            <span className="sv-voice-status sv-voice-status--ok" role="status">
              {copy.testOk(cloudTest.message ?? 'OK', cloudTest.elapsedMs ?? 0)}
            </span>
          </SettingsRow>
        )}
        {cloudTest.status === 'error' && (
          <SettingsRow id="media.cloudTestResult" title={copy.testConnection} width="block">
            <span className="sv-voice-status sv-voice-status--err" role="alert">
              {copy.testFailed(cloudTest.message ?? '')}
            </span>
          </SettingsRow>
        )}
      </SettingsRowGroup>
    </div>
  );
}
