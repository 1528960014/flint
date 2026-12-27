import { useState, type KeyboardEvent } from 'react';
import { Eye, EyeOff, X } from 'lucide-react';
import { Button, IconButton, Input, Select } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { SettingsPageHeader, SettingsRow, SettingsRowGroup } from '../primitives';
import { CLOUD_PRESETS, GEMINI_PRESETS, mediaCopy } from './copy';
import { useVoiceCloudDraft } from './useVoiceCloudDraft';
import type { VoiceSettingsController } from './useVoiceSettings';

interface Props {
  voice: VoiceSettingsController;
}

/** Sub-page: Gemini / OpenAI-compatible STT with race-free editing, key reveal, presets & remote model fetching. */
export function VoiceCloudSubPage({ voice }: Props) {
  const { i18n } = useTranslation('settings');
  const copy = mediaCopy(i18n?.language);
  const { readState, reloadConfig, cloudTest, setCloudTest } = voice;
  const [showKey, setShowKey] = useState(false);

  const cloud = useVoiceCloudDraft(voice, {
    saveFailed: copy.saveConfigFailed,
    fetchNeedUrl: copy.fetchNeedUrl,
  });
  const presets = cloud.isGemini ? GEMINI_PRESETS : CLOUD_PRESETS;
  const pageTitle = cloud.isGemini ? copy.geminiCloudTitle : copy.cloudSttTitle;

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    void cloud.commitDraft().catch(() => undefined);
  };

  if (readState === 'loading' || readState === 'error') {
    return (
      <div className="sv-sheet" data-settings-v2-subpage="voice-cloud" data-testid="voice-cloud-subpage"
        data-openbitfun-scene="settings" data-openbitfun-part="content">
        <SettingsPageHeader title={pageTitle} />
        <SettingsRowGroup title={copy.cloudGroup}>
          {readState === 'loading' ? (
            <div style={{ padding: '12px 16px' }}><ConfigLoadingState label={copy.cloudLoading} rows={3} /></div>
          ) : (
            <div style={{ padding: '12px 16px' }} role="alert">
              <ConfigRetryState message={copy.cloudLoadFailed} retryLabel={copy.retry} onRetry={() => void reloadConfig(true)} />
            </div>
          )}
        </SettingsRowGroup>
      </div>
    );
  }

  return (
    <div className="sv-sheet" data-settings-v2-subpage="voice-cloud" data-testid="voice-cloud-subpage"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader
        title={pageTitle}
        actions={
          <div className="sv-voice-head-actions">
            <Button
              size="sm"
              variant="primary"
              loading={cloud.saving}
              disabled={cloud.saving || !cloud.isDirty}
              onMouseDown={e => e.preventDefault()}
              onClick={() => void cloud.commitDraft().catch(() => undefined)}
            >
              {cloud.saving ? copy.savingConfig : copy.saveConfig}
            </Button>
            <Button
              size="sm"
              variant="outline"
              loading={cloudTest.status === 'testing'}
              disabled={cloudTest.status === 'testing' || cloud.saving}
              onMouseDown={e => e.preventDefault()}
              onClick={() => void cloud.handleTestCloud()}
            >
              {cloudTest.status === 'testing' ? copy.testing : copy.testConnection}
            </Button>
          </div>
        }
      />

      <div className="sv-voice-presets" role="group" aria-label={copy.presetsTitle}>
        {presets.map(preset => {
          const matched = cloud.draft.baseUrl.trim() === preset.baseUrl
            && cloud.draft.modelId.trim() === preset.modelId;
          return (
            <Button
              key={preset.id}
              size="sm"
              variant={matched ? 'primary' : 'outline'}
              aria-pressed={matched}
              onMouseDown={e => e.preventDefault()}
              onClick={() => cloud.applyPreset(preset.baseUrl, preset.modelId)}
            >
              {preset.label}
            </Button>
          );
        })}
      </div>

      <SettingsRowGroup
        title={copy.cloudGroup}
        note={cloud.saveState === 'error' ? (
          <span className="sv-voice-status sv-voice-status--err" role="alert">{cloud.saveError}</span>
        ) : cloud.saveState === 'saved' ? (
          <span className="sv-voice-status sv-voice-status--ok" role="status">{copy.savedConfig}</span>
        ) : undefined}
      >
        <SettingsRow
          id="media.cloudImport"
          title={copy.importProvider}
          description={cloud.providerOptions.length > 0 ? copy.importProviderDesc : copy.importProviderEmpty}
          width="choice"
        >
          <Select
            size="sm"
            aria-label={copy.importProvider}
            value={cloud.selectedProviderKey}
            placeholder={copy.importProviderPlaceholder}
            disabled={cloud.providerOptions.length === 0}
            options={cloud.providerOptions}
            onValueChange={val => cloud.importProviderCredentials(String(Array.isArray(val) ? val[0] : val))}
          />
        </SettingsRow>

        <SettingsRow
          id="media.cloudApiKey"
          title={cloud.isGemini ? copy.apiKeyGemini : copy.apiKeyCloud}
          description={cloud.isGemini ? copy.apiKeyGeminiDesc : copy.apiKeyCloudDesc}
          width="input"
        >
          <div className="sv-voice-field-row">
            <Input
              data-settings-draft="true"
              size="sm"
              type={showKey ? 'text' : 'password'}
              autoComplete="new-password"
              spellCheck={false}
              hideNativePasswordReveal
              aria-label={cloud.isGemini ? copy.apiKeyGemini : copy.apiKeyCloud}
              placeholder={cloud.isGemini ? 'AQ... / AIzaSy...' : 'sk-...'}
              value={cloud.draft.apiKey}
              onChange={e => cloud.editField('apiKey', e.currentTarget.value)}
              onKeyDown={handleInputKeyDown}
              onBlur={cloud.handleInputBlur}
            />
            <IconButton
              size="sm"
              variant="quiet"
              aria-label={showKey ? copy.hideKey : copy.showKey}
              icon={showKey ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
              onMouseDown={e => e.preventDefault()}
              onClick={() => setShowKey(v => !v)}
            />
            {cloud.draft.apiKey.length > 0 && (
              <IconButton
                size="sm"
                variant="quiet"
                disabled={cloud.saving}
                aria-label={copy.clearKey}
                icon={<X size={14} aria-hidden="true" />}
                onMouseDown={e => e.preventDefault()}
                onClick={() => void (async () => {
                  const ok = await confirmDanger(copy.clearKey, cloud.isGemini ? copy.apiKeyGemini : copy.apiKeyCloud, {
                    confirmText: copy.clearKey,
                  });
                  if (!ok) return;
                  setCloudTest({ status: 'idle' });
                  void cloud.commitDraft({ apiKey: '' }).catch(() => undefined);
                })()}
              />
            )}
          </div>
        </SettingsRow>

        <SettingsRow
          id="media.cloudBaseUrl"
          title={cloud.isGemini ? copy.baseUrlGemini : copy.baseUrlCloud}
          description={cloud.isGemini ? copy.baseUrlGeminiDesc : copy.baseUrlCloudDesc}
          width="input"
        >
          <Input
            data-settings-draft="true"
            size="sm"
            spellCheck={false}
            aria-label={cloud.isGemini ? copy.baseUrlGemini : copy.baseUrlCloud}
            placeholder={cloud.isGemini ? 'https://generativelanguage.googleapis.com' : 'https://api.siliconflow.cn/v1'}
            value={cloud.draft.baseUrl}
            onChange={e => cloud.editField('baseUrl', e.currentTarget.value)}
            onKeyDown={handleInputKeyDown}
            onBlur={cloud.handleInputBlur}
          />
        </SettingsRow>

        <SettingsRow
          id="media.cloudModelId"
          title={cloud.isGemini ? copy.modelIdGemini : copy.modelIdCloud}
          description={cloud.isGemini ? copy.modelIdGeminiDesc : undefined}
          width="input"
        >
          <div className="sv-voice-fetch-row">
            <Input
              data-settings-draft="true"
              size="sm"
              spellCheck={false}
              aria-label={cloud.isGemini ? copy.modelIdGemini : copy.modelIdCloud}
              placeholder={cloud.isGemini ? 'gemini-flash-lite-latest' : 'FunAudioLLM/SenseVoiceSmall'}
              value={cloud.draft.modelId}
              onChange={e => cloud.editField('modelId', e.currentTarget.value)}
              onKeyDown={handleInputKeyDown}
              onBlur={cloud.handleInputBlur}
            />
            <Button
              size="sm"
              variant="outline"
              loading={cloud.fetching}
              disabled={cloud.fetching || !cloud.draft.baseUrl.trim()}
              onMouseDown={e => e.preventDefault()}
              onClick={() => void cloud.fetchRemoteModels()}
            >
              {cloud.fetching ? copy.fetchingModels : copy.fetchModels}
            </Button>
          </div>
        </SettingsRow>

        {(cloud.fetchState === 'ok' || cloud.fetchState === 'empty' || cloud.fetchState === 'error') && (
          <SettingsRow id="media.cloudModels" title={copy.fetchModels} width="block">
            {cloud.fetchState === 'error' && (
              <span className="sv-voice-status sv-voice-status--err" role="alert">
                {copy.fetchFailed(cloud.fetchError)}
              </span>
            )}
            {cloud.fetchState === 'empty' && (
              <span className="sv-voice-status sv-voice-status--muted" role="status">
                {copy.fetchEmpty}
              </span>
            )}
            {cloud.fetchState === 'ok' && (
              <>
                <span className="sv-voice-status sv-voice-status--muted" role="status">
                  {copy.fetchHint(cloud.remoteModels.length)}
                </span>
                <div className="sv-voice-model-chips" data-testid="voice-remote-models">
                  {cloud.remoteModels.map(id => {
                    const active = cloud.draft.modelId.trim() === id;
                    return (
                      <Button
                        key={id}
                        size="sm"
                        variant={active ? 'primary' : 'outline'}
                        aria-pressed={active}
                        onClick={() => cloud.pickModel(id)}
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
