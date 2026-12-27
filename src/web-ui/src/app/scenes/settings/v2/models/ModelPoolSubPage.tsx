import { useMemo, useState } from 'react';
import { IconButton, SearchField, Select, StatusPill, Switch } from '@openbitfun/ui';
import { Play, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { getEffectiveModelCapabilities } from '@/infrastructure/config/services/modelCategory';
import { getModelTags } from '@/infrastructure/config/services/modelTags';
import { getProviderDisplayName } from '@/infrastructure/config/services/modelConfigs';
import type { AIModelConfig, DefaultModelsConfig, TaskModelsConfig } from '@/infrastructure/config/types';
import { useNotification } from '@/shared/notification-system';
import { SettingsRowGroup } from '../primitives';
import { modelsCopy } from './copy';
import { countModelRefs, type ProviderSummary } from './modelsState';
import type { TestStatus } from './useModelsData';

type Filter = 'all' | 'enabled' | 'disabled' | 'vision' | 'speech';

interface Props {
  models: AIModelConfig[];
  providers: ProviderSummary[];
  defaults: DefaultModelsConfig;
  taskModels: TaskModelsConfig;
  testing: Record<string, boolean>;
  testResults: Record<string, TestStatus | null>;
  connectionTestSupported: boolean;
  onTest: (model: AIModelConfig, ok: (ms: number) => string, fail: string) => Promise<TestStatus | null>;
  onToggleEnabled: (id: string, enabled: boolean) => Promise<void>;
  onDeleteModel: (id: string) => Promise<void>;
}

export function ModelPoolSubPage({
  models,
  providers,
  defaults,
  taskModels,
  testing,
  testResults,
  connectionTestSupported,
  onTest,
  onToggleEnabled,
  onDeleteModel,
}: Props) {
  const { i18n } = useTranslation('settings/models');
  const copy = modelsCopy(i18n?.language);
  const notification = useNotification();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [providerKey, setProviderKey] = useState('all');
  const [pendingToggles, setPendingToggles] = useState<Set<string>>(() => new Set());

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const providerIds = providerKey === 'all'
      ? null
      : new Set(providers.find(item => item.key === providerKey)?.models.map(model => model.id) ?? []);

    return models.filter(model => {
      if (providerIds && (!model.id || !providerIds.has(model.id))) return false;
      const caps = getEffectiveModelCapabilities(model);
      if (filter === 'enabled' && !model.enabled) return false;
      if (filter === 'disabled' && model.enabled) return false;
      if (filter === 'vision' && !caps.includes('image_understanding')) return false;
      if (filter === 'speech' && !caps.includes('speech_recognition')) return false;
      if (!q) return true;
      const haystack = [
        model.model_name,
        model.name,
        getProviderDisplayName(model),
        ...getModelTags(model),
      ].join(' ').toLowerCase();
      return haystack.includes(q);
    });
  }, [filter, models, providerKey, providers, query]);

  const filters: readonly { id: Filter; label: string }[] = [
    { id: 'all', label: copy.all },
    { id: 'enabled', label: copy.enabled },
    { id: 'disabled', label: copy.disabled },
    { id: 'vision', label: copy.vision },
    { id: 'speech', label: copy.speech },
  ];

  const handleDelete = async (model: AIModelConfig) => {
    if (!model.id) return;
    const refs = countModelRefs([model.id], defaults, taskModels);
    const confirmed = await confirmDanger(
      copy.deleteModelTitle(model.model_name),
      copy.deleteModelMsg(refs),
      { confirmText: copy.confirmDelete },
    );
    if (!confirmed) return;
    try { await onDeleteModel(model.id); }
    catch { notification.error(copy.saveFailed); }
  };

  return (
    <div data-settings-v2-subpage="pool">
      <div className="sv-models-toolbar">
        <SearchField
          size="sm"
          className="sv-models-toolbar__search"
          value={query}
          onValueChange={setQuery}
          placeholder={copy.searchModels}
          aria-label={copy.searchModels}
        />
        <div className="sv-models-toolbar__select">
          <Select
            size="sm"
            aria-label={copy.allProviders}
            value={providerKey}
            options={[
              { value: 'all', label: copy.allProviders },
              ...providers.map(item => ({ value: item.key, label: item.name })),
            ]}
            onValueChange={val => setProviderKey(String(val))}
          />
        </div>
      </div>

      <div className="sv-models-filters" role="group">
        {filters.map(item => (
          <button
            key={item.id}
            type="button"
            className="sv-models-filter"
            aria-pressed={filter === item.id}
            onClick={() => setFilter(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <SettingsRowGroup title={copy.poolTitle} count={filtered.length}>
        {filtered.length === 0 ? (
          <div className="sv-models-empty">{copy.noMatches}</div>
        ) : filtered.map(model => {
          const id = model.id ?? model.model_name;
          const isTesting = Boolean(model.id && testing[model.id]);
          const result = model.id ? testResults[model.id] : null;
          const tags = getModelTags(model);
          return (
            <div key={id} className="sv-models-row" data-testid="settings-model-row"
              data-openbitfun-scene="settings" data-openbitfun-part="row">
              <div className="sv-models-row__main">
                <div className="sv-models-row__title">
                  <span className="sv-models-dot" data-state={isTesting ? 'testing' : result ? (result.success ? 'ok' : 'error') : 'idle'} />
                  <span className="sv-models-mono">{model.model_name}</span>
                </div>
                <div className="sv-models-row__tags">
                  <span>{getProviderDisplayName(model)}</span>
                  {tags.map(tag => <StatusPill key={tag} tone="neutral">{tag}</StatusPill>)}
                  {result && <span>{result.message}</span>}
                </div>
              </div>
              <div className="sv-models-row__controls">
                {connectionTestSupported && (
                  <IconButton size="xs" variant="quiet" aria-label={copy.testConnection} loading={isTesting}
                    icon={<Play size={13} />} onClick={() => void onTest(model, copy.testOk, copy.testFail)} />
                )}
                <IconButton size="xs" variant="quiet" tone="danger" aria-label={copy.deleteModel}
                  icon={<Trash2 size={13} />} onClick={() => void handleDelete(model)} />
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
    </div>
  );
}
