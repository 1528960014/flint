import { useEffect, useState } from 'react';
import { BookA, Cloud, Cpu, Plus } from 'lucide-react';
import { Button, Input, Select, Switch } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { formatVoiceShortcutLabel } from '@/flow_chat/features/voiceInput/shortcutGesture';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import {
  ImageGenerationAcquisitionRow,
  ImageGenerationDefaultSlot,
  ImageGenerationDialogs,
} from '@/infrastructure/config/components/image-generation/ImageGenerationSection';
import { useImageGenerationSettings } from '@/infrastructure/config/components/image-generation/useImageGenerationSettings';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { labels } from '../../catalog/labels';
import { parseStrictInteger, useBlurCommitDraft } from '../../hooks/useBlurCommitDraft';
import { useSettingsApply } from '../../hooks/useSettingsApply';
import { useSettingsStore } from '../../settingsStore';
import type { SettingsPageProps } from '../../settingsTypes';
import { openHome, useRoute } from '../navigation';
import {
  SettingsDrillRow,
  SettingsPageHeader,
  SettingsRow,
  SettingsRowGroup,
  SettingsSubPage,
} from '../primitives';
import { mediaCopy } from './copy';
import {
  modelProgressPercent,
  useVoiceSettings,
  type VoiceProvider,
} from './useVoiceSettings';
import { VoiceCloudSubPage } from './VoiceCloudSubPage';
import { VoiceModelsSubPage } from './VoiceModelsSubPage';
import { VoiceVocabularySubPage } from './VoiceVocabularySubPage';
import './voice.scss';

const SUBPAGE_TRIGGERS: Readonly<Record<string, string>> = {
  'voice-models': 'media.voiceModels',
  'voice-cloud': 'media.voiceCloud',
  'voice-vocabulary': 'media.vocabulary',
};

function shortEndpoint(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  try { return new URL(trimmed).host; }
  catch { return trimmed; }
}

/**
 * Voice (STT) & Image Generation v2 — 3 crisp top-level cards + 3 drill-in sub-pages:
 * `voice-models`, `voice-cloud`, and `voice-vocabulary`.
 */
export default function MediaPage(_props: SettingsPageProps) {
  const { i18n } = useTranslation('settings');
  const { t: tMedia } = useTranslation('settings/media');
  const { t: tCommon } = useTranslation('common');
  const { t: tErrors } = useTranslation('errors');
  const navLabels = labels(i18n?.language);
  const copy = mediaCopy(i18n?.language);
  const route = useRoute();
  const voice = useVoiceSettings();
  const imageSettings = useImageGenerationSettings();
  const { config, activeProvider, selectedLocalModel, vocabTerms, devices, readState } = voice;
  const [shortcutError, setShortcutError] = useState<string | null>(null);

  const activeSubPage = route.subPage && route.subPage in SUBPAGE_TRIGGERS ? route.subPage : undefined;

  useEffect(() => {
    if (!activeSubPage) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-settings-draft="true"], [role="dialog"]')) return;
      event.preventDefault();
      event.stopPropagation();
      openHome('media', SUBPAGE_TRIGGERS[activeSubPage]);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeSubPage]);

  const enabledApply = useSettingsApply<boolean>({ value: config.enabled, onCommit: next => voice.updateConfig({ enabled: next }) });
  const engineApply = useSettingsApply<VoiceProvider>({ value: activeProvider, onCommit: next => voice.switchProvider(next) });
  const micApply = useSettingsApply<string>({ value: config.microphone_device_id || '', onCommit: next => voice.updateConfig({ microphone_device_id: next }) });
  const langApply = useSettingsApply<string>({ value: config.default_language || 'auto', onCommit: next => voice.updateConfig({ default_language: next }) });
  const correctionApply = useSettingsApply<boolean>({ value: config.correction_enabled !== false, onCommit: next => voice.updateConfig({ correction_enabled: next }) });
  const maxSecondsDraft = useBlurCommitDraft({
    value: String(config.max_recording_seconds),
    validate: text => (parseStrictInteger(text, 10, 300) === null ? copy.maxSecondsRange : null),
    onCommit: async text => {
      const parsed = parseStrictInteger(text, 10, 300);
      if (parsed === null) throw new Error(copy.maxSecondsRange);
      await voice.updateConfig({ max_recording_seconds: parsed });
    },
  });

  const openSubPage = (subPage: keyof typeof SUBPAGE_TRIGGERS) => {
    useSettingsStore.getState().openDestination(
      { pageId: 'ai.media' },
      getInteractionMotion(),
      { subPage, rowId: SUBPAGE_TRIGGERS[subPage] },
    );
  };

  if (activeSubPage === 'voice-models') {
    return (
      <SettingsSubPage parent={navLabels.media} onBack={() => openHome('media', 'media.voiceModels')}>
        <VoiceModelsSubPage voice={voice} />
      </SettingsSubPage>
    );
  }
  if (activeSubPage === 'voice-cloud') {
    return (
      <SettingsSubPage parent={navLabels.media} onBack={() => openHome('media', 'media.voiceCloud')}>
        <VoiceCloudSubPage voice={voice} />
      </SettingsSubPage>
    );
  }
  if (activeSubPage === 'voice-vocabulary') {
    return (
      <SettingsSubPage parent={navLabels.media} onBack={() => openHome('media', 'media.vocabulary')}>
        <VoiceVocabularySubPage voice={voice} />
      </SettingsSubPage>
    );
  }

  const localStatus = !selectedLocalModel
    ? copy.statusNotDownloaded
    : selectedLocalModel.preparation.phase === 'ready'
      ? copy.statusReady
      : selectedLocalModel.preparation.phase === 'downloading'
        ? copy.statusDownloading(modelProgressPercent(selectedLocalModel))
        : selectedLocalModel.preparation.phase === 'verifying'
          ? copy.statusVerifying(modelProgressPercent(selectedLocalModel))
          : copy.statusNotDownloaded;

  const hasCloudKey = Boolean(config.cloud_api_key.trim());
  const cloudSummary = [config.cloud_model_id.trim(), shortEndpoint(config.cloud_base_url)]
    .filter(Boolean).join(' · ') || copy.statusUnconfigured;

  return (
    <div className="sv-sheet" data-settings-v2-page="media" data-testid="media-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={navLabels.media} />

      <SettingsRowGroup title={copy.voiceGroup}>
        {readState === 'loading' ? (
          <div style={{ padding: '12px 16px' }}><ConfigLoadingState label={tCommon('status.loading')} rows={1} /></div>
        ) : readState === 'error' ? (
          <div style={{ padding: '12px 16px' }}>
            <ConfigRetryState
              message={tErrors('config.loadError')}
              retryLabel={tCommon('actions.retry')}
              onRetry={() => void voice.reloadConfig(true)}
            />
          </div>
        ) : (
          <>
            <SettingsRow id="media.voice" title={copy.voiceEnable} description={copy.voiceEnableDesc} width="switch" feedback={enabledApply}>
              <Switch aria-label={copy.voiceEnable} checked={enabledApply.value} disabled={enabledApply.pending}
                onChange={e => void enabledApply.apply(e.target.checked)} />
            </SettingsRow>

            {config.enabled && (
              <>
                <SettingsRow id="media.engine" title={copy.engine} width="choice" feedback={engineApply}>
                  <Select size="sm" aria-label={copy.engine} value={engineApply.value} disabled={engineApply.pending}
                    options={[
                      { value: 'local', label: copy.engineLocal },
                      { value: 'gemini', label: copy.engineGemini },
                      { value: 'cloud', label: copy.engineCloud },
                    ]}
                    onValueChange={val => void engineApply.apply(String(Array.isArray(val) ? val[0] : val) as VoiceProvider)} />
                </SettingsRow>

                {activeProvider === 'local' ? (
                  <SettingsDrillRow
                    id="media.voiceModels"
                    title={copy.localModelsTitle}
                    icon={<Cpu size={16} aria-hidden="true" />}
                    summary={selectedLocalModel?.name ?? copy.statusNoModel}
                    status={localStatus}
                    onClick={() => openSubPage('voice-models')}
                  />
                ) : (
                  <SettingsDrillRow
                    id="media.voiceCloud"
                    title={activeProvider === 'gemini' ? copy.geminiCloudTitle : copy.cloudSttTitle}
                    icon={<Cloud size={16} aria-hidden="true" />}
                    summary={cloudSummary}
                    status={activeProvider === 'gemini'
                      ? (hasCloudKey ? copy.statusKeyConfigured : copy.statusKeyMissing)
                      : (hasCloudKey && config.cloud_base_url.trim() ? copy.statusConfigured : copy.statusUnconfigured)}
                    onClick={() => openSubPage('voice-cloud')}
                  />
                )}
              </>
            )}
          </>
        )}
      </SettingsRowGroup>

      {readState === 'ready' && config.enabled && (
        <SettingsRowGroup title={copy.prefsGroup}>
          <SettingsRow id="media.mic" title={copy.mic} description={copy.micDesc} width="choice" feedback={micApply}>
            <Select
              size="sm"
              aria-label={copy.mic}
              value={micApply.value}
              disabled={micApply.pending}
              options={[
                { value: '', label: copy.micDefault },
                ...devices.map((d, idx) => ({ value: d.deviceId, label: d.label || copy.micFallback(idx + 1) })),
              ]}
              onValueChange={val => void micApply.apply(String(Array.isArray(val) ? val[0] : val))}
            />
          </SettingsRow>

          <SettingsRow id="media.language" title={copy.language} width="choice" feedback={langApply}>
            <Select
              size="sm"
              aria-label={copy.language}
              value={langApply.value}
              disabled={langApply.pending}
              options={[
                { value: 'auto', label: copy.langAuto },
                { value: 'zh', label: copy.langZh },
                { value: 'en', label: copy.langEn },
                { value: 'ja', label: copy.langJa },
                { value: 'ko', label: copy.langKo },
                { value: 'yue', label: copy.langYue },
              ]}
              onValueChange={val => void langApply.apply(String(Array.isArray(val) ? val[0] : val))}
            />
          </SettingsRow>

          <SettingsRow id="media.shortcut" title={copy.shortcut} description={shortcutError ?? copy.shortcutDesc} width="choice">
            <div className="sv-voice-inline">
              <Button
                size="sm"
                variant={voice.capturingShortcut ? 'primary' : 'outline'}
                onClick={() => { setShortcutError(null); voice.setCapturingShortcut(v => !v); }}
              >
                {voice.capturingShortcut
                  ? copy.shortcutCapture
                  : (formatVoiceShortcutLabel(config.shortcut_code) || copy.shortcutUnset)}
              </Button>
              {config.shortcut_code && (
                <Button size="sm" variant="quiet" onClick={() => {
                  setShortcutError(null);
                  void voice.updateConfig({ shortcut_code: '' }).catch(() => setShortcutError(copy.shortcutSaveFailed));
                }}>
                  {copy.shortcutDisable}
                </Button>
              )}
            </div>
            {shortcutError && <div className="sv-error" role="alert">{shortcutError}</div>}
          </SettingsRow>

          <SettingsRow id="media.maxSeconds" title={copy.maxSeconds} description={copy.maxSecondsDesc} width="input"
            feedback={{ saved: maxSecondsDraft.saved, pending: maxSecondsDraft.pending, error: maxSecondsDraft.error, retry: maxSecondsDraft.retry }}>
            <Input {...maxSecondsDraft.inputProps} size="sm" inputMode="numeric" aria-label={copy.maxSeconds} disabled={maxSecondsDraft.pending} />
          </SettingsRow>

          <SettingsRow id="media.correction" title={copy.correction} description={copy.correctionDesc} width="switch" feedback={correctionApply}>
            <Switch aria-label={copy.correction} checked={correctionApply.value} disabled={correctionApply.pending}
              onChange={e => void correctionApply.apply(e.target.checked)} />
          </SettingsRow>

          <SettingsDrillRow
            id="media.vocabulary"
            title={copy.vocabulary}
            icon={<BookA size={16} aria-hidden="true" />}
            summary={copy.vocabularyDesc}
            count={vocabTerms.length}
            onClick={() => openSubPage('voice-vocabulary')}
          />
        </SettingsRowGroup>
      )}

      <div id="settings-section-image-generation">
        <SettingsRowGroup
          title={tMedia('title')}
          actions={(
            <Button
              size="sm"
              variant="outline"
              leadingIcon={<Plus size={14} aria-hidden="true" />}
              disabled={imageSettings.loading || imageSettings.loadError || imageSettings.saving || Boolean(imageSettings.testingId)}
              data-testid="image-service-add"
              onClick={imageSettings.openCreate}
            >
              {tMedia('acquisition.add')}
            </Button>
          )}
        >
          <ImageGenerationAcquisitionRow settings={imageSettings} hideHeader />
          <ImageGenerationDefaultSlot settings={imageSettings} />
        </SettingsRowGroup>
      </div>
      <ImageGenerationDialogs settings={imageSettings} />
    </div>
  );
}
