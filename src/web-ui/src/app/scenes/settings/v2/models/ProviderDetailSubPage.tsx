import { useRef, useState } from 'react';
import { Button, IconButton, Input, StatusPill, Switch } from '@openbitfun/ui';
import { Check, Copy, KeyRound, Pencil, Play, RefreshCw, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { getEffectiveModelCapabilities } from '@/infrastructure/config/services/modelCategory';
import { getModelTags } from '@/infrastructure/config/services/modelTags';
import type { AIModelConfig, DefaultModelsConfig, TaskModelsConfig } from '@/infrastructure/config/types';
import { useNotification } from '@/shared/notification-system';
import { ProductBrandIcon } from '@/shared/ui/ProductBrandIcon';
import { settingsCopy } from '../../pages/shared/settingsCopy';
import { SettingsRow, SettingsRowGroup } from '../primitives';
import { modelsCopy } from './copy';
import { aggregateProviderTestState, countModelRefs, parseModelNameList, type ProviderSummary } from './modelsState';
import { EditEndpointDialog, UpdateApiKeyDialog } from './ProviderDialogs';
import { ModelEditDialog } from './ModelEditDialog';
import { ProviderModelDiscoveryDialog } from './ProviderModelDiscoveryDialog';
import type { AddModelsOptions, AddModelsResult, TestStatus } from './useModelsData';

interface Props {
  summary: ProviderSummary;
  defaults: DefaultModelsConfig;
  taskModels: TaskModelsConfig;
  testing: Record<string, boolean>;
  testResults: Record<string, TestStatus | null>;
  connectionTestSupported: boolean;
  onTest: (model: AIModelConfig, ok: (ms: number) => string, fail: string) => Promise<TestStatus | null>;
  onToggleEnabled: (id: string, enabled: boolean) => Promise<void>;
  onAddModels: (summary: ProviderSummary, modelNames: readonly string[], options?: AddModelsOptions) => Promise<AddModelsResult>;
  onDeleteModel: (id: string) => Promise<void>;
  onDeleteProvider: (groupKey: string) => Promise<void>;
  onUpdateConnection: (groupKey: string, patch: { name?: string; provider?: string; base_url?: string; api_key?: string; clearApiKey?: boolean }) => Promise<void>;
  onUpdateModel?: (id: string, patch: Partial<AIModelConfig>) => Promise<void>;
  onBack: () => void;
}

export function ProviderDetailSubPage({
  summary,
  defaults,
  taskModels,
  testing,
  testResults,
  connectionTestSupported,
  onTest,
  onToggleEnabled,
  onAddModels,
  onDeleteModel,
  onDeleteProvider,
  onUpdateConnection, onUpdateModel, onBack,
}: Props) {
  const { i18n } = useTranslation('settings/models');
  const copy = modelsCopy(i18n?.language);
  const notification = useNotification();
  const [editingKey, setEditingKey] = useState(false);
  const [editingEndpoint, setEditingEndpoint] = useState(false);
  const [editingModel, setEditingModel] = useState<AIModelConfig | null>(null);
  const [discoverOpen, setDiscoverOpen] = useState(false);
  const [newModel, setNewModel] = useState('');
  const [adding, setAdding] = useState(false);
  const [addFeedback, setAddFeedback] = useState<{ tone: 'error' | 'warning' | 'success'; message: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [pendingToggles, setPendingToggles] = useState<Set<string>>(() => new Set());
  const addInputRef = useRef<HTMLInputElement>(null);

  const testState = aggregateProviderTestState(summary, testing, testResults);
  const capLabels: Record<string, string> = {
    text_chat: copy.chat,
    function_calling: copy.tools,
    image_understanding: copy.vision,
    speech_recognition: copy.speech,
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(summary.baseUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      notification.error(copy.saveFailed);
    }
  };

  const handleTestProvider = async () => {
    const target = summary.models.find(model => model.enabled) ?? summary.models[0];
    if (!target) return;
    const result = await onTest(target, copy.testOk, copy.testFail);
    if (result?.success) notification.success(result.message);
    else if (result) notification.error(result.message);
  };

  const applyAddFeedback = (result: AddModelsResult): boolean => {
    const addedCount = result.added.length;
    const skippedCount = result.skipped.length;
    if (addedCount === 0 && skippedCount > 0) {
      const msg = copy.allModelsDuplicate(skippedCount);
      setAddFeedback({ tone: 'warning', message: msg });
      notification.warning(msg);
      return false;
    }
    if (addedCount > 0) {
      const msg = skippedCount > 0
        ? copy.modelsAddedWithSkipped(addedCount, skippedCount)
        : (addedCount === 1 ? copy.modelAdded(result.added[0]) : copy.modelsAddedCount(addedCount));
      setAddFeedback({ tone: 'success', message: msg });
      notification.success(msg);
      return true;
    }
    return false;
  };

  const handleAdd = async () => {
    const parsed = parseModelNameList(newModel);
    if (!parsed.length || adding) return;
    setAdding(true);
    setAddFeedback(null);
    try {
      const result = await onAddModels(summary, parsed);
      if (applyAddFeedback(result)) setNewModel('');
    } catch (error) {
      const msg = error instanceof Error && error.message.trim() ? error.message : copy.saveFailed;
      setAddFeedback({ tone: 'error', message: msg });
      notification.error(msg);
    } finally {
      setAdding(false);
    }
  };

  const handleDiscoveryAdd = async (modelNames: readonly string[], options?: AddModelsOptions) => {
    const result = await onAddModels(summary, modelNames, options);
    applyAddFeedback(result);
    return result;
  };

  const handleDeleteProvider = async () => {
    const refs = countModelRefs(summary.models.map(m => m.id ?? ''), defaults, taskModels);
    const confirmed = await confirmDanger(
      copy.deleteProviderTitle(summary.name),
      copy.deleteProviderMsg(summary.totalCount, refs),
      { confirmText: copy.confirmDelete },
    );
    if (!confirmed) return;
    try { await onDeleteProvider(summary.key); onBack(); }
    catch { notification.error(copy.saveFailed); }
  };

  const handleClearKey = async () => {
    const confirmed = await confirmDanger(
      copy.clearKeyTitle(summary.name),
      copy.clearKeyMsg(summary.name, summary.totalCount),
      { confirmText: copy.confirmClearKey },
    );
    if (!confirmed) return;
    try { await onUpdateConnection(summary.key, { api_key: '', clearApiKey: true }); }
    catch { notification.error(copy.saveFailed); }
  };

  const handleDeleteModel = async (model: AIModelConfig) => {
    if (!model.id) return;
    const refs = countModelRefs([model.id], defaults, taskModels);
    const confirmed = await confirmDanger(
      copy.deleteModelTitle(model.model_name),
      copy.deleteModelMsg(refs),
      { confirmText: copy.confirmDelete },
    );
    if (!confirmed) return;
    try {
      await onDeleteModel(model.id);
      if (summary.totalCount <= 1) onBack();
    } catch { notification.error(copy.saveFailed); }
  };

  return (
    <div data-settings-v2-subpage={`provider:${summary.key}`}>
      <div className="sv-models-hero" data-openbitfun-scene="settings" data-openbitfun-part="group">
        <div className="sv-models-hero__id">
          <span className="sv-icon" aria-hidden="true">
            {summary.providerId ? <ProductBrandIcon productId={summary.providerId} size={18} /> : summary.name.slice(0, 2).toUpperCase()}
          </span>
          <div>
            <div className="sv-models-hero__title">{summary.name}</div>
            <div className="sv-models-hero__meta">
              <span className="sv-models-dot" data-state={testState} aria-hidden="true" />
              <span>{summary.host || summary.baseUrl}</span>
              <StatusPill tone="neutral">{summary.isSubscription ? copy.subscriptionFormat : summary.format}</StatusPill>
              <span className="sv-models-badge">{copy.enabledCount(summary.enabledCount, summary.totalCount)}</span>
            </div>
          </div>
        </div>
        <div className="sv-models-actions">
          {connectionTestSupported && (
            <Button size="sm" variant="outline" leadingIcon={<Play size={13} />} loading={testState === 'testing'}
              onClick={() => void handleTestProvider()}>
              {testState === 'testing' ? copy.testing : copy.testConnection}
            </Button>
          )}
          {!summary.isSubscription && (
            <>
              <Button size="sm" variant="outline" leadingIcon={<KeyRound size={13} />} onClick={() => setEditingKey(true)}>
                {copy.updateKey}
              </Button>
              <Button size="sm" variant="outline" leadingIcon={<Pencil size={13} />} onClick={() => setEditingEndpoint(true)}>
                {copy.editEndpoint}
              </Button>
            </>
          )}
          <Button size="sm" variant="outline" tone="danger" leadingIcon={<Trash2 size={13} />}
            onClick={() => void handleDeleteProvider()}>
            {copy.deleteProvider}
          </Button>
        </div>
      </div>

      <SettingsRowGroup title={copy.connectionGroup} note={summary.isSubscription ? copy.readOnlyKeyHint : copy.storageNote}>
        <SettingsRow id={`provider.${summary.key}.endpoint`} title={copy.endpoint} width="input">
          <div className="sv-models-actions">
            <span className="sv-models-mono sv-models-note">{summary.baseUrl || '—'}</span>
            {summary.baseUrl && (
              <IconButton size="xs" variant="quiet" aria-label={copy.copy}
                icon={copied ? <Check size={13} /> : <Copy size={13} />} onClick={() => void handleCopy()} />
            )}
          </div>
        </SettingsRow>
        <SettingsRow id={`provider.${summary.key}.key`} title={copy.credentials} width="choice">
          <div className="sv-models-actions">
            <StatusPill tone={summary.hasKey || summary.isSubscription ? 'success' : 'neutral'}>
              {summary.isSubscription ? copy.subscriptionFormat : summary.hasKey ? copy.configured : copy.notConfigured}
            </StatusPill>
            {!summary.isSubscription && summary.hasKey && (
              <Button size="sm" variant="outline" tone="danger" onClick={() => void handleClearKey()}>
                {copy.clearKey}
              </Button>
            )}
          </div>
        </SettingsRow>
      </SettingsRowGroup>

      <SettingsRowGroup
        title={copy.modelsGroup}
        count={summary.totalCount}
        actions={!summary.isSubscription ? (
          <Button size="sm" variant="outline" leadingIcon={<RefreshCw size={13} />}
            data-testid="settings-provider-fetch-models"
            onClick={() => setDiscoverOpen(true)}>
            {copy.fetchModels}
          </Button>
        ) : undefined}
      >
        {!summary.isSubscription && (
          <>
            <div className="sv-models-add-row">
              <Input ref={addInputRef} size="sm" value={newModel} placeholder={copy.addModelPlaceholder} disabled={adding}
                onChange={e => { setNewModel(e.target.value); if (addFeedback) setAddFeedback(null); }}
                onPaste={e => {
                  const text = e.clipboardData?.getData('text') ?? '';
                  if (!/[\r\n]/.test(text)) return;
                  e.preventDefault();
                  const normalized = text.replace(/[\r\n]+/g, ', ');
                  const input = e.currentTarget;
                  const start = input.selectionStart ?? newModel.length;
                  const end = input.selectionEnd ?? newModel.length;
                  setNewModel(`${newModel.slice(0, start)}${normalized}${newModel.slice(end)}`);
                  if (addFeedback) setAddFeedback(null);
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void handleAdd(); }
                }} />
              <Button size="sm" variant="primary" disabled={!newModel.trim() || adding} loading={adding}
                onClick={() => void handleAdd()}>
                {copy.addModel}
              </Button>
            </div>
            {addFeedback && (
              <p
                role={addFeedback.tone === 'success' ? 'status' : 'alert'}
                className="sv-models-inline-feedback"
                data-tone={addFeedback.tone}
              >
                {addFeedback.message}
              </p>
            )}
          </>
        )}
        {summary.models.map(model => {
          const id = model.id ?? model.model_name;
          const isTesting = Boolean(model.id && testing[model.id]);
          const result = model.id ? testResults[model.id] : null;
          const caps = getEffectiveModelCapabilities(model).map(cap => capLabels[cap] ?? cap);
          const tags = getModelTags(model);
          return (
            <div key={id} className="sv-models-row" data-openbitfun-scene="settings" data-openbitfun-part="row">
              <div className="sv-models-row__main">
                <div className="sv-models-row__title">
                  <span className="sv-models-dot" data-state={isTesting ? 'testing' : result ? (result.success ? 'ok' : 'error') : 'idle'} />
                  <span className="sv-models-mono">{model.model_name}</span>
                </div>
                <div className="sv-models-row__tags">
                  {caps.map(label => <StatusPill key={label} tone="neutral">{label}</StatusPill>)}
                  {tags.map(tag => <StatusPill key={tag} tone="neutral">{tag}</StatusPill>)}
                  {result && <span>{result.message}</span>}
                </div>
              </div>
              <div className="sv-models-row__controls">
                {connectionTestSupported && (
                  <IconButton size="xs" variant="quiet" aria-label={copy.testConnection} loading={isTesting}
                    icon={<Play size={13} />} onClick={() => void onTest(model, copy.testOk, copy.testFail)} />
                )}
                {onUpdateModel && model.id && (
                  <IconButton size="xs" variant="quiet" aria-label={settingsCopy(i18n?.language, 'Edit model', '编辑模型', '編輯模型')}
                    icon={<Pencil size={13} />} onClick={() => setEditingModel(model)} />
                )}
                <IconButton size="xs" variant="quiet" tone="danger" aria-label={copy.deleteModel}
                  icon={<Trash2 size={13} />} onClick={() => void handleDeleteModel(model)} />
                <Switch aria-label={model.model_name} checked={model.enabled} disabled={pendingToggles.has(id)}
                  onChange={e => {
                    if (!model.id) return;
                    const checked = e.target.checked;
                    setPendingToggles(prev => { const next = new Set(prev); next.add(id); return next; });
                    void onToggleEnabled(model.id, checked).catch(() => notification.error(copy.saveFailed))
                      .finally(() => setPendingToggles(prev => { const next = new Set(prev); next.delete(id); return next; }));
                  }} />
              </div>
            </div>
          );
        })}
      </SettingsRowGroup>

      {editingKey && (
        <UpdateApiKeyDialog key={summary.key} summary={summary} onSave={apiKey => onUpdateConnection(summary.key, { api_key: apiKey })} onClose={() => setEditingKey(false)} />
      )}
      {editingEndpoint && (
        <EditEndpointDialog key={summary.key} summary={summary} onSave={patch => onUpdateConnection(summary.key, patch)} onClose={() => setEditingEndpoint(false)} />
      )}
      {editingModel && onUpdateModel && (
        <ModelEditDialog key={editingModel.id} model={editingModel} onSave={onUpdateModel} onClose={() => setEditingModel(null)} />
      )}
      {discoverOpen && (
        <ProviderModelDiscoveryDialog key={summary.key} summary={summary} onAddModels={handleDiscoveryAdd}
          onSwitchToManual={() => window.setTimeout(() => addInputRef.current?.focus(), 0)} onClose={() => setDiscoverOpen(false)} />
      )}
    </div>
  );
}
