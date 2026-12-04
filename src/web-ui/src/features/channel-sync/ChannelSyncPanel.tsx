import { useEffect, useState } from 'react';

import { Alert, Button, Checkbox, Input, Select, StatusPill } from '@openbitfun/ui';

import { useI18n } from '@/infrastructure/i18n';

import {
  SYNC_TARGET_DEFINITIONS,
  buildUnifiedDiff,
  createEmptyChannelDraft,
  isValidBaseUrl,
  resolveTargetFilePath,
  validateChannelDraft,
  withProtocolDefaults,
} from './channelSyncAdapters';
import {
  applyChannelSync,
  fetchChannelModels,
  listChannelSyncTargets,
  previewChannelSync,
  testChannelConnection,
  type ChannelSyncApplyPayload,
} from './channelSyncApi';
import type {
  ChannelDraft,
  ChannelProtocol,
  ChannelSyncResult,
  ConnectionTestResult,
  PreviewTargetResult,
  RemoteModelInfo,
  SyncTargetId,
  SyncTargetStatus,
} from './types';

import './ChannelSyncPanel.scss';

export interface ChannelSyncPanelProps {
  onApplied?: (payload: ChannelSyncApplyPayload, channelName: string) => void;
}

type Activity = 'idle' | 'fetching' | 'testing' | 'previewing' | 'applying';

interface PanelNotice {
  tone: 'info' | 'warning' | 'error' | 'success';
  title: string;
  message: string;
}

const ALL_TARGETS: SyncTargetId[] = SYNC_TARGET_DEFINITIONS.map(target => target.id);

function fallbackTargets(): SyncTargetStatus[] {
  return SYNC_TARGET_DEFINITIONS.map(definition => ({
    id: definition.id,
    filePath: definition.filePath,
    format: definition.format,
    available: false,
    availability: 'host-unavailable',
  }));
}

function targetLabel(
  t: (key: string, options?: Record<string, unknown>) => string,
  id: SyncTargetId,
): string {
  switch (id) {
    case 'flint':
      return t('channelSync.targets.flint');
    case 'omp':
      return t('channelSync.targets.omp');
    case 'codex':
      return t('channelSync.targets.codex');
    case 'opencode':
      return t('channelSync.targets.opencode');
    case 'claude-code':
      return t('channelSync.targets.claudeCode');
    default:
      return id;
  }
}

function targetNote(
  t: (key: string, options?: Record<string, unknown>) => string,
  id: SyncTargetId,
): string | null {
  switch (id) {
    case 'flint':
      return t('channelSync.targets.flintNote');
    case 'codex':
      return t('channelSync.targets.codexNote');
    case 'claude-code':
      return t('channelSync.targets.claudeNote');
    default:
      return null;
  }
}

function protocolLabel(
  t: (key: string, options?: Record<string, unknown>) => string,
  protocol: ChannelProtocol,
): string {
  switch (protocol) {
    case 'openai-compatible':
      return t('channelSync.protocols.openai');
    case 'anthropic-compatible':
      return t('channelSync.protocols.anthropic');
    case 'deepseek':
      return t('channelSync.protocols.deepseek');
    case 'gemini':
      return t('channelSync.protocols.gemini');
    default:
      return protocol;
  }
}

function warningLabel(
  t: (key: string, options?: Record<string, unknown>) => string,
  warning: NonNullable<PreviewTargetResult['warnings']>[number],
): string {
  switch (warning) {
    case 'protocol_needs_openai_bridge':
      return t('channelSync.warnings.openaiBridge');
    case 'codex_env_key_required':
      return t('channelSync.warnings.codexEnv');
    case 'claude_profile_uses_config_dir':
      return t('channelSync.warnings.claudeConfigDir');
    default:
      return warning;
  }
}

function formatLatency(
  formatNumber: (value: number) => string,
  result: ConnectionTestResult,
): string {
  return result.ok
    ? `${formatNumber(result.latencyMs)} ms`
    : result.errorCode === 'timeout'
      ? '2 s'
      : '';
}

export function ChannelSyncPanel({ onApplied }: ChannelSyncPanelProps = {}) {
  const { t, formatNumber } = useI18n('settings/models');
  const [draft, setDraft] = useState<ChannelDraft>(() => createEmptyChannelDraft());
  const [models, setModels] = useState<RemoteModelInfo[]>([]);
  const [selectedModelIds, setSelectedModelIds] = useState<Set<string>>(() => new Set());
  const [modelQuery, setModelQuery] = useState('');
  const [targets, setTargets] = useState<SyncTargetStatus[]>(fallbackTargets);
  const [selectedTargetIds, setSelectedTargetIds] = useState<SyncTargetId[]>(ALL_TARGETS);
  const [errors, setErrors] = useState(() => validateChannelDraft(draft, ALL_TARGETS, false));
  const [attempted, setAttempted] = useState(false);
  const [activity, setActivity] = useState<Activity>('idle');
  const [showKey, setShowKey] = useState(false);
  const [connection, setConnection] = useState<ConnectionTestResult | null>(null);
  const [preview, setPreview] = useState<PreviewTargetResult[] | null>(null);
  const [applied, setApplied] = useState<ChannelSyncApplyPayload | null>(null);
  const [notice, setNotice] = useState<PanelNotice | null>(null);

  const selectedModels = models.filter(model => selectedModelIds.has(model.id));
  const busy = activity !== 'idle';

  useEffect(() => {
    let cancelled = false;
    void listChannelSyncTargets(createEmptyChannelDraft()).then(result => {
      if (cancelled) return;
      if (result.status === 'ok') {
        setTargets(result.data);
      } else {
        setTargets(result.status === 'error' ? fallbackTargets() : (result.fallback ?? fallbackTargets()));
        if (result.status === 'backend_pending') {
          setNotice({
            tone: 'warning',
            title: t('channelSync.notices.backendPendingTitle'),
            message: t('channelSync.notices.backendPending'),
          });
        } else if (result.status === 'desktop_only') {
          setNotice({
            tone: 'info',
            title: t('channelSync.notices.desktopOnlyTitle'),
            message: t('channelSync.notices.desktopOnly'),
          });
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [t]);

  useEffect(() => {
    setErrors(validateChannelDraft(draft, selectedTargetIds, selectedModels.length > 0));
    // `selectedModels` is derived from `models` and `selectedModelIds`.
  }, [draft, selectedTargetIds, models, selectedModelIds]);

  function patchDraft(patch: Partial<ChannelDraft>) {
    setDraft(current => ({ ...current, ...patch }));
    setPreview(null);
    setApplied(null);
    setConnection(null);
  }

  function resetPreviewState() {
    setPreview(null);
    setApplied(null);
  }

  function toggleModel(modelId: string, selected: boolean) {
    setSelectedModelIds(current => {
      const next = new Set(current);
      if (selected) next.add(modelId);
      else next.delete(modelId);
      return next;
    });
    resetPreviewState();
  }

  function toggleTarget(targetId: SyncTargetId, selected: boolean) {
    setSelectedTargetIds(current => {
      const next = selected
        ? [...current, targetId]
        : current.filter(id => id !== targetId);
      return ALL_TARGETS.filter(id => next.includes(id));
    });
    resetPreviewState();
  }

  function unavailableNotice(result: ChannelSyncResult<unknown>): PanelNotice | null {
    if (result.status === 'backend_pending') {
      return {
        tone: 'warning',
        title: t('channelSync.notices.backendPendingTitle'),
        message: t('channelSync.notices.backendPending'),
      };
    }
    if (result.status === 'desktop_only') {
      return {
        tone: 'info',
        title: t('channelSync.notices.desktopOnlyTitle'),
        message: t('channelSync.notices.desktopOnly'),
      };
    }
    if (result.status === 'error') {
      return {
        tone: 'error',
        title: t('channelSync.errors.requestFailed'),
        message: result.message,
      };
    }
    return null;
  }

  function ensureChannelReady(requireModels: boolean): boolean {
    setAttempted(true);
    if (!draft.name.trim() || !isValidBaseUrl(draft.baseUrl) || !draft.apiKey.trim()) return false;
    if (requireModels && selectedModels.length === 0) return false;
    return true;
  }

  async function refreshTargets() {
    const result = await listChannelSyncTargets(draft);
    if (result.status === 'ok') {
      setTargets(result.data);
      setNotice(null);
      return;
    }
    setTargets(result.status === 'error' ? fallbackTargets() : (result.fallback ?? fallbackTargets()));
    setNotice(unavailableNotice(result));
  }

  async function handleFetchModels() {
    if (!ensureChannelReady(false)) return;
    setActivity('fetching');
    setNotice(null);
    const result = await fetchChannelModels(draft);
    setActivity('idle');
    if (result.status === 'ok') {
      setModels(result.data);
      setSelectedModelIds(new Set(result.data.map(model => model.id)));
      resetPreviewState();
      if (result.data.length === 0) {
        setNotice({
          tone: 'info',
          title: t('channelSync.models.empty'),
          message: t('channelSync.models.noMatches'),
        });
      }
      return;
    }
    setNotice(unavailableNotice(result));
  }

  async function handleTestConnection() {
    if (!ensureChannelReady(false)) return;
    setActivity('testing');
    setNotice(null);
    const result = await testChannelConnection(draft, selectedModels[0]?.id);
    setActivity('idle');
    if (result.status === 'ok') {
      setConnection(result.data);
      if (!result.data.ok) {
        setNotice({
          tone: 'error',
          title: t('channelSync.status.failed'),
          message: result.data.message ?? t('channelSync.errors.testFailed'),
        });
      }
      return;
    }
    setNotice(unavailableNotice(result));
  }

  async function handlePreview() {
    if (!ensureChannelReady(true)) return;
    if (selectedTargetIds.length === 0) {
      setAttempted(true);
      return;
    }
    setActivity('previewing');
    setNotice(null);
    const result = await previewChannelSync(
      draft,
      selectedModels.map(model => model.id),
      selectedTargetIds,
    );
    setActivity('idle');
    if (result.status === 'ok') {
      setPreview(result.data);
      setApplied(null);
      return;
    }
    setNotice(unavailableNotice(result));
  }

  async function handleApply() {
    if (!preview || preview.every(target => !target.changed)) return;
    setActivity('applying');
    setNotice(null);
    const result = await applyChannelSync(
      draft,
      selectedModels.map(model => model.id),
      preview.map(target => target.targetId),
    );
    setActivity('idle');
    if (result.status === 'ok') {
      setApplied(result.data);
      onApplied?.(result.data, draft.name.trim() || draft.id);
      if (result.data.partialFailures.length > 0) {
        setNotice({
          tone: 'warning',
          title: t('channelSync.errors.applyPartial'),
          message: result.data.partialFailures
            .map(failure => `${targetLabel(t, failure.targetId)}: ${failure.message}`)
            .join(' · '),
        });
      }
      return;
    }
    setNotice(unavailableNotice(result));
  }

  const visibleModels = models.filter(model => {
    const query = modelQuery.trim().toLowerCase();
    if (!query) return true;
    return model.id.toLowerCase().includes(query)
      || (model.displayName ?? '').toLowerCase().includes(query);
  });
  const visibleSelected = visibleModels.filter(model => selectedModelIds.has(model.id));
  const changedPreviewCount = preview?.filter(target => target.changed).length ?? 0;

  return (
    <div
      className="openbitfun-channel-sync"
      data-openbitfun-component="channel-sync-panel"
      data-openbitfun-part="root"
      data-openbitfun-status={activity}
    >
      {notice && (
        <div data-openbitfun-component="channel-sync-panel" data-openbitfun-part="notice">
          <Alert
            className="openbitfun-channel-sync__notice"
            tone={notice.tone}
            title={notice.title}
            message={notice.message}
          />
        </div>
      )}

      <section className="openbitfun-channel-sync__group">
        <header
          className="openbitfun-channel-sync__header"
          data-openbitfun-component="channel-sync-panel"
          data-openbitfun-part="header"
        >
          <div className="openbitfun-channel-sync__heading">
            <h3 className="openbitfun-channel-sync__sectionTitle">{t('channelSync.formTitle')}</h3>
            <p className="openbitfun-channel-sync__sectionHint">{t('channelSync.formDescription')}</p>
          </div>
          <span
            className="openbitfun-channel-sync__pill"
            data-openbitfun-component="channel-sync-panel"
            data-openbitfun-part="status"
          >
            <StatusPill
              tone={connection ? (connection.ok ? 'success' : 'danger') : 'neutral'}
              shape="pill"
            >
              {activity === 'testing'
                ? t('channelSync.status.testing')
                : connection
                  ? connection.ok
                    ? t('channelSync.status.connected', {
                      latency: formatLatency(formatNumber, connection),
                    })
                    : t('channelSync.status.failed')
                  : t('channelSync.status.untested')}
            </StatusPill>
          </span>
        </header>

        <div className="openbitfun-channel-sync__card">
          <div
            className="openbitfun-channel-sync__form"
            data-openbitfun-component="channel-sync-panel"
            data-openbitfun-part="form"
          >
            <label
              className="openbitfun-channel-sync__field"
              data-openbitfun-component="channel-sync-panel"
              data-openbitfun-part="field"
            >
              <span className="openbitfun-channel-sync__label">{t('channelSync.fields.name')}</span>
              <Input
                size="sm"
                value={draft.name}
                onValueChange={value => patchDraft({ name: value })}
                placeholder={t('channelSync.placeholders.name')}
                invalid={attempted && errors.name === true}
                autoComplete="off"
              />
              {attempted && errors.name && (
                <span className="openbitfun-channel-sync__error">
                  {t('channelSync.errors.nameRequired')}
                </span>
              )}
            </label>

            <label
              className="openbitfun-channel-sync__field"
              data-openbitfun-component="channel-sync-panel"
              data-openbitfun-part="field"
            >
              <span className="openbitfun-channel-sync__label">{t('channelSync.fields.protocol')}</span>
              <Select
                size="sm"
                value={draft.protocol}
                onValueChange={value => {
                  const protocol = String(value) as ChannelProtocol;
                  setDraft(current => withProtocolDefaults(current, protocol));
                  resetPreviewState();
                  setConnection(null);
                }}
                options={[
                  { value: 'openai-compatible', label: protocolLabel(t, 'openai-compatible') },
                  { value: 'anthropic-compatible', label: protocolLabel(t, 'anthropic-compatible') },
                  { value: 'deepseek', label: protocolLabel(t, 'deepseek') },
                  { value: 'gemini', label: protocolLabel(t, 'gemini') },
                ]}
              />
            </label>

            <label
              className="openbitfun-channel-sync__field openbitfun-channel-sync__field--wide"
              data-openbitfun-component="channel-sync-panel"
              data-openbitfun-part="field"
            >
              <span className="openbitfun-channel-sync__label">{t('channelSync.fields.baseUrl')}</span>
              <Input
                size="sm"
                className="openbitfun-channel-sync__mono"
                value={draft.baseUrl}
                onValueChange={value => patchDraft({ baseUrl: value })}
                placeholder={t('channelSync.placeholders.baseUrl')}
                invalid={attempted && errors.baseUrl === true}
                spellCheck={false}
                autoComplete="off"
              />
              {attempted && errors.baseUrl && (
                <span className="openbitfun-channel-sync__error">
                  {t('channelSync.errors.baseUrlInvalid')}
                </span>
              )}
            </label>

            <label
              className="openbitfun-channel-sync__field openbitfun-channel-sync__field--wide"
              data-openbitfun-component="channel-sync-panel"
              data-openbitfun-part="field"
            >
              <span className="openbitfun-channel-sync__label">{t('channelSync.fields.apiKey')}</span>
              <div className="openbitfun-channel-sync__keyRow">
                <Input
                  size="sm"
                  className="openbitfun-channel-sync__mono"
                  type={showKey ? 'text' : 'password'}
                  value={draft.apiKey}
                  onValueChange={value => patchDraft({ apiKey: value })}
                  placeholder={t('channelSync.placeholders.apiKey')}
                  invalid={attempted && errors.apiKey === true}
                  hideNativePasswordReveal
                  spellCheck={false}
                  autoComplete="off"
                />
                <Button
                  size="sm"
                  variant="quiet"
                  onClick={() => setShowKey(current => !current)}
                  aria-label={showKey ? t('channelSync.actions.hideKey') : t('channelSync.actions.revealKey')}
                  aria-pressed={showKey}
                >
                  {showKey ? t('channelSync.actions.hideKey') : t('channelSync.actions.revealKey')}
                </Button>
              </div>
              <span className="openbitfun-channel-sync__hint">{t('channelSync.keyHint')}</span>
              {attempted && errors.apiKey && (
                <span className="openbitfun-channel-sync__error">
                  {t('channelSync.errors.apiKeyRequired')}
                </span>
              )}
            </label>
          </div>

          <div
            className="openbitfun-channel-sync__actions"
            data-openbitfun-component="channel-sync-panel"
            data-openbitfun-part="actions"
          >
            <div className="openbitfun-channel-sync__actionButtons">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void handleFetchModels()}
                loading={activity === 'fetching'}
                disabled={busy}
              >
                {t('channelSync.actions.fetchModels')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void handleTestConnection()}
                loading={activity === 'testing'}
                disabled={busy}
              >
                {t('channelSync.actions.testConnection')}
              </Button>
            </div>
            <span className="openbitfun-channel-sync__hint">{t('channelSync.testHint')}</span>
          </div>
        </div>
      </section>

      <section
        className="openbitfun-channel-sync__group"
        data-openbitfun-component="channel-sync-panel"
        data-openbitfun-part="models"
      >
        <div className="openbitfun-channel-sync__sectionHead">
          <div className="openbitfun-channel-sync__heading">
            <h4 className="openbitfun-channel-sync__sectionTitle">{t('channelSync.models.title')}</h4>
            <p className="openbitfun-channel-sync__sectionHint">
              {models.length > 0
                ? t('channelSync.models.selected', {
                  selected: formatNumber(selectedModels.length),
                  total: formatNumber(models.length),
                })
                : t('channelSync.models.empty')}
            </p>
          </div>
          {models.length > 0 && (
            <div className="openbitfun-channel-sync__sectionActions">
              <Input
                size="sm"
                value={modelQuery}
                onValueChange={setModelQuery}
                placeholder={t('channelSync.placeholders.modelSearch')}
                aria-label={t('channelSync.placeholders.modelSearch')}
              />
              <Button
                size="xs"
                variant="quiet"
                onClick={() => {
                  const allVisibleSelected = visibleModels.length > 0
                    && visibleSelected.length === visibleModels.length;
                  setSelectedModelIds(current => {
                    const next = new Set(current);
                    for (const model of visibleModels) {
                      if (allVisibleSelected) next.delete(model.id);
                      else next.add(model.id);
                    }
                    return next;
                  });
                  resetPreviewState();
                }}
              >
                {visibleModels.length > 0 && visibleSelected.length === visibleModels.length
                  ? t('channelSync.actions.clearVisible')
                  : t('channelSync.actions.selectVisible')}
              </Button>
            </div>
          )}
        </div>

        {models.length > 0 && (
          <div className="openbitfun-channel-sync__card">
            <div
              className="openbitfun-channel-sync__modelList"
              data-openbitfun-component="channel-sync-panel"
              data-openbitfun-part="modelList"
              role="group"
              aria-label={t('channelSync.models.title')}
            >
              {visibleModels.length === 0 ? (
                <p className="openbitfun-channel-sync__emptyRow">{t('channelSync.models.noMatches')}</p>
              ) : visibleModels.map(model => (
                <div
                  key={model.id}
                  className="openbitfun-channel-sync__modelItem"
                  data-openbitfun-component="channel-sync-panel"
                  data-openbitfun-part="modelItem"
                >
                  <Checkbox
                    checked={selectedModelIds.has(model.id)}
                    onCheckedChange={checked => toggleModel(model.id, checked)}
                    label={<code className="openbitfun-channel-sync__modelId">{model.id}</code>}
                    description={(
                      <span className="openbitfun-channel-sync__modelMeta">
                        {model.displayName && <span>{model.displayName}</span>}
                        <span>
                          {model.contextWindow
                            ? t('channelSync.models.contextWindow', {
                              tokens: formatNumber(model.contextWindow),
                            })
                            : t('channelSync.models.unknownContext')}
                        </span>
                      </span>
                    )}
                  />
                </div>
              ))}
            </div>
          </div>
        )}
        {attempted && errors.models && (
          <span className="openbitfun-channel-sync__error">
            {t('channelSync.errors.modelsRequired')}
          </span>
        )}
      </section>

      <section
        className="openbitfun-channel-sync__group"
        data-openbitfun-component="channel-sync-panel"
        data-openbitfun-part="targets"
      >
        <div className="openbitfun-channel-sync__sectionHead">
          <div className="openbitfun-channel-sync__heading">
            <h4 className="openbitfun-channel-sync__sectionTitle">{t('channelSync.targets.title')}</h4>
            <p className="openbitfun-channel-sync__sectionHint">{t('channelSync.targets.description')}</p>
          </div>
          <Button size="xs" variant="quiet" onClick={() => void refreshTargets()}>
            {t('channelSync.actions.refreshTargets')}
          </Button>
        </div>

        <div
          className="openbitfun-channel-sync__card openbitfun-channel-sync__targetList"
          data-openbitfun-component="channel-sync-panel"
          data-openbitfun-part="targetList"
        >
          {targets.map(target => {
            const localPath = resolveTargetFilePath(target.id, draft);
            const path = target.filePath && !target.filePath.includes('<channel>')
              ? target.filePath
              : localPath;
            const note = targetNote(t, target.id);
            return (
              <div
                className="openbitfun-channel-sync__targetItem"
                data-openbitfun-component="channel-sync-panel"
                data-openbitfun-part="targetItem"
                data-available={target.available ? 'true' : 'false'}
                key={target.id}
              >
                <Checkbox
                  checked={selectedTargetIds.includes(target.id)}
                  onCheckedChange={checked => toggleTarget(target.id, checked)}
                  label={targetLabel(t, target.id)}
                  description={(
                    <span className="openbitfun-channel-sync__targetMeta">
                      {path && <code className="openbitfun-channel-sync__targetPath">{path}</code>}
                      {note && <span>{note}</span>}
                    </span>
                  )}
                  disabled={target.availability === 'unsupported'}
                />
                {!target.available && target.availability !== 'host-unavailable' && (
                  <StatusPill className="openbitfun-channel-sync__targetFlag" tone="warning" shape="pill">
                    {t('channelSync.targets.unavailable')}
                  </StatusPill>
                )}
              </div>
            );
          })}
        </div>
        {attempted && errors.targets && (
          <span className="openbitfun-channel-sync__error">
            {t('channelSync.errors.targetsRequired')}
          </span>
        )}
      </section>

      <section
        className="openbitfun-channel-sync__group"
        data-openbitfun-component="channel-sync-panel"
        data-openbitfun-part="preview"
      >
        <div className="openbitfun-channel-sync__sectionHead">
          <div className="openbitfun-channel-sync__heading">
            <h4 className="openbitfun-channel-sync__sectionTitle">{t('channelSync.preview.title')}</h4>
            <p className="openbitfun-channel-sync__sectionHint">{t('channelSync.preview.description')}</p>
          </div>
          <Button
            variant="primary"
            size="sm"
            onClick={() => void handlePreview()}
            loading={activity === 'previewing'}
            disabled={busy || selectedTargetIds.length === 0}
          >
            {t('channelSync.actions.preview')}
          </Button>
        </div>

        <div className="openbitfun-channel-sync__card">
          {!preview ? (
            <p className="openbitfun-channel-sync__emptyRow">{t('channelSync.preview.empty')}</p>
          ) : preview.length === 0 ? (
            <p className="openbitfun-channel-sync__emptyRow">{t('channelSync.preview.noTargets')}</p>
          ) : (
            <div className="openbitfun-channel-sync__previewList">
              {preview.map(target => {
                const diff = target.changed
                  ? buildUnifiedDiff(target.redactedBefore, target.redactedAfter)
                  : '';
                return (
                  <article
                    className="openbitfun-channel-sync__previewItem"
                    data-openbitfun-component="channel-sync-panel"
                    data-openbitfun-part="previewItem"
                    key={target.targetId}
                  >
                    <header className="openbitfun-channel-sync__previewHead">
                      <div className="openbitfun-channel-sync__previewTitle">
                        <strong>{targetLabel(t, target.targetId)}</strong>
                        {target.filePath && (
                          <code className="openbitfun-channel-sync__targetPath">{target.filePath}</code>
                        )}
                      </div>
                      <StatusPill
                        tone={target.changed ? 'warning' : 'neutral'}
                        shape="pill"
                      >
                        {target.changed ? t('channelSync.preview.changed') : t('channelSync.preview.unchanged')}
                      </StatusPill>
                    </header>
                    <pre
                      className="openbitfun-channel-sync__diff"
                      data-openbitfun-component="channel-sync-panel"
                      data-openbitfun-part="diff"
                    >
                      {diff || t('channelSync.preview.diffEmpty')}
                    </pre>
                    {(target.warnings ?? []).length > 0 && (
                      <ul className="openbitfun-channel-sync__warnings">
                        {(target.warnings ?? []).map(warning => (
                          <li key={warning}>{warningLabel(t, warning)}</li>
                        ))}
                      </ul>
                    )}
                    {target.backupPath && (
                      <p className="openbitfun-channel-sync__hint">
                        {t('channelSync.preview.backup', { path: target.backupPath })}
                      </p>
                    )}
                  </article>
                );
              })}
            </div>
          )}

          {preview && preview.length > 0 && (
            <div
              className="openbitfun-channel-sync__applyRow"
              data-openbitfun-component="channel-sync-panel"
              data-openbitfun-part="apply"
            >
              <span className="openbitfun-channel-sync__hint">
                {changedPreviewCount > 0
                  ? t('channelSync.preview.changedCount', { count: formatNumber(changedPreviewCount) })
                  : t('channelSync.preview.noChanges')}
              </span>
              <Button
                size="sm"
                variant="primary"
                onClick={() => void handleApply()}
                loading={activity === 'applying'}
                disabled={busy || changedPreviewCount === 0}
              >
                {t('channelSync.actions.apply')}
              </Button>
            </div>
          )}
        </div>

        {applied && (
          <div data-openbitfun-component="channel-sync-panel" data-openbitfun-part="applied">
            <Alert
              className="openbitfun-channel-sync__notice"
              tone={applied.partialFailures.length > 0 ? 'warning' : 'success'}
              title={t('channelSync.applied.title')}
              message={t('channelSync.applied.message', {
                count: formatNumber(applied.applied.length),
              })}
              description={applied.applied.length > 0 ? (
                <ul className="openbitfun-channel-sync__appliedList">
                  {applied.applied.map(target => (
                    <li key={target.targetId}>
                      {targetLabel(t, target.targetId)}
                      {target.backupPath ? ` · .bak ${target.backupPath}` : ''}
                    </li>
                  ))}
                </ul>
              ) : undefined}
            />
          </div>
        )}
      </section>
    </div>
  );
}

export default ChannelSyncPanel;
