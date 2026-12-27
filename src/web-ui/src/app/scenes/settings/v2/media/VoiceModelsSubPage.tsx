import { Button, Select, StatusPill } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { useSettingsApply } from '../../hooks/useSettingsApply';
import { SettingsPageHeader, SettingsRow, SettingsRowGroup } from '../primitives';
import { mediaCopy } from './copy';
import {
  formatVoiceMegabytes,
  modelProgressPercent,
  type VoiceSettingsController,
} from './useVoiceSettings';

interface Props {
  voice: VoiceSettingsController;
}

/** Sub-page: local offline sherpa-onnx download source and flat model rows (no card-in-card nesting). */
export function VoiceModelsSubPage({ voice }: Props) {
  const { i18n } = useTranslation('settings');
  const copy = mediaCopy(i18n?.language);
  const { catalog, catalogState, config, modelErrors, setModelErrors, modelBusy, refreshCatalog, updateConfig, prepareModel, cancelModelDownload, removeModel } = voice;

  const sourceApply = useSettingsApply<string>({
    value: config.download_source || 'auto',
    onCommit: next => updateConfig({ download_source: next }),
  });

  const models = catalog?.models ?? [];

  return (
    <div className="sv-sheet" data-settings-v2-subpage="voice-models" data-testid="voice-models-subpage"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={copy.localModelsTitle} />

      <SettingsRowGroup title={copy.modelsGroupSource}>
        <SettingsRow
          id="media.downloadSource"
          title={copy.downloadSource}
          description={copy.downloadSourceDesc}
          width="choice"
          feedback={sourceApply}
        >
          <Select
            size="sm"
            aria-label={copy.downloadSource}
            value={sourceApply.value}
            disabled={sourceApply.pending}
            options={[
              { value: 'auto', label: copy.sourceAuto },
              { value: 'mirror', label: copy.sourceMirror },
              { value: 'official', label: copy.sourceOfficial },
            ]}
            onValueChange={val => void sourceApply.apply(String(Array.isArray(val) ? val[0] : val))}
          />
        </SettingsRow>
      </SettingsRowGroup>

      <SettingsRowGroup title={copy.modelsGroupList} count={models.length}>
        {catalogState === 'loading' && !catalog ? (
          <div style={{ padding: '12px 16px' }}><ConfigLoadingState label={copy.modelsLoading} rows={2} /></div>
        ) : catalogState === 'error' ? (
          <div style={{ padding: '12px 16px' }} role="alert">
            <ConfigRetryState message={copy.modelsLoadFailed} retryLabel={copy.retry} onRetry={() => void refreshCatalog()} />
          </div>
        ) : catalog && !catalog.supported ? (
          <div className="sv-voice-empty">{copy.modelsUnsupported}</div>
        ) : models.length === 0 ? (
          <div className="sv-voice-empty">{copy.modelsEmpty}</div>
        ) : (
          <div className="sv-voice-list" data-testid="voice-models-list">
            {models.map(model => {
              const isSelected = config.model_id === model.id;
              const prep = model.preparation;
              const pct = modelProgressPercent(model);
              const isBusy = prep.phase === 'downloading' || prep.phase === 'verifying';
              const isActionPending = Boolean(modelBusy[model.id]);
              const errorText = modelErrors[model.id] || (prep.phase === 'failed' ? prep.error : undefined);
              const meta = [prep.source, prep.resource].filter(Boolean).join(' · ');

              return (
                <div key={model.id} className="sv-voice-model" data-voice-model={model.id}>
                  <div className="sv-voice-model__top">
                    <div className="sv-voice-model__info">
                      <div className="sv-voice-model__head">
                        <span>{model.name}</span>
                        {model.recommended && <StatusPill tone="accent">{copy.modelRecommended}</StatusPill>}
                        <StatusPill tone="neutral">{formatVoiceMegabytes(model.downloadBytes)}</StatusPill>
                        <StatusPill tone="neutral">{copy.modelRam(model.ramHint)}</StatusPill>
                      </div>
                      <div className="sv-voice-model__desc">{model.description}</div>
                    </div>

                    <div className="sv-voice-model__actions">
                      {prep.phase === 'ready' ? (
                        <>
                          {isSelected ? (
                            <StatusPill tone="success">{copy.modelInUse}</StatusPill>
                          ) : (
                            <Button
                              size="sm"
                              variant="primary"
                              onClick={() => {
                                setModelErrors(prev => { const next = { ...prev }; delete next[model.id]; return next; });
                                void updateConfig({ model_id: model.id }).catch(() => {
                                  setModelErrors(prev => ({ ...prev, [model.id]: copy.modelSwitchFailed }));
                                });
                              }}
                            >
                              {copy.modelSetDefault}
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="quiet"
                            loading={isActionPending}
                            disabled={isActionPending}
                            onClick={() => void (async () => {
                              const sizeText = formatVoiceMegabytes(model.downloadBytes);
                              const ok = await confirmDanger(
                                `${copy.modelDelete}: ${model.name}`,
                                `${model.name} (${sizeText})`,
                                { confirmText: copy.modelDelete },
                              );
                              if (ok) await removeModel(model);
                            })()}
                          >
                            {copy.modelDelete}
                          </Button>
                        </>
                      ) : isBusy ? (
                        <Button
                          size="sm"
                          variant="outline"
                          loading={isActionPending}
                          disabled={isActionPending}
                          onClick={() => void cancelModelDownload(model.id)}
                        >
                          {copy.modelCancel}
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="primary"
                          loading={isActionPending}
                          disabled={isActionPending || (catalog ? !catalog.supported : false)}
                          onClick={() => void prepareModel(model)}
                        >
                          {prep.completedBytes > 0 ? copy.modelResume(pct) : copy.modelDownload}
                        </Button>
                      )}
                    </div>
                  </div>

                  {isBusy && (
                    <div className="sv-voice-progress" role="status" aria-live="polite">
                      <div className="sv-voice-progress__track">
                        <div className="sv-voice-progress__fill" style={{ transform: `scaleX(${pct / 100})` }} />
                      </div>
                      <div className="sv-voice-progress__meta">
                        <span>
                          {prep.phase === 'verifying'
                            ? copy.modelVerifyingText(prep.resource ?? '')
                            : copy.modelDownloadingText(meta ? ` · ${meta}` : '')}
                        </span>
                        <span>
                          {formatVoiceMegabytes(prep.completedBytes)} / {formatVoiceMegabytes(prep.totalBytes)} ({pct}%)
                        </span>
                      </div>
                    </div>
                  )}

                  {errorText && (
                    <div className="sv-voice-status sv-voice-status--err" role="alert">
                      {errorText}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </SettingsRowGroup>
    </div>
  );
}
