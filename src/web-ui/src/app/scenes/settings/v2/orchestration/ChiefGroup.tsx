import { useEffect, useMemo, useState } from 'react';
import { Button, Input, Select, Switch } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import {
  type ChiefConfigPatch,
  ENGINE_OPTIONS,
  localizeEngineLabel,
  useSuperAgentStore,
} from '@/core/super-agent';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { filterSelectableTextChatModels } from '@/infrastructure/config/services/modelCategory';
import { getModelDisplayName } from '@/infrastructure/config/services/modelConfigs';
import type { AIModelConfig } from '@/infrastructure/config/types';
import { useNotification } from '@/shared/notification-system';
import { parseStrictInteger, useBlurCommitDraft } from '../../hooks/useBlurCommitDraft';
import { useSettingsApply } from '../../hooks/useSettingsApply';
import { SettingsRow, SettingsRowGroup } from '../primitives';
import { orchestrationCopy } from './copy';

const FOLLOW_PRIMARY = '__follow_primary__';

function NumberDraftRow({
  id, title, description, value, min, max, onCommit,
}: {
  id: string;
  title: string;
  description: string;
  value: number;
  min: number;
  max: number;
  onCommit: (next: number) => Promise<unknown>;
}) {
  const draft = useBlurCommitDraft({
    value: String(value),
    validate: text => (parseStrictInteger(text, min, max) === null ? `${min}–${max}` : null),
    onCommit: async text => {
      const parsed = parseStrictInteger(text, min, max);
      if (parsed === null) throw new Error(`${min}–${max}`);
      await onCommit(parsed);
    },
  });
  return (
    <SettingsRow id={id} title={title} description={description} width="input" feedback={{
      saved: draft.saved, pending: draft.pending, error: draft.error, retry: draft.retry,
    }}>
      <Input {...draft.inputProps} size="sm" inputMode="numeric" aria-label={title} disabled={draft.pending} />
    </SettingsRow>
  );
}

/**
 * Super-Agent Chief card — zero manual Save button.
 * Preserves delta-only PATCH commits, authoritative-snapshot lock, and draft safety across patrol refreshes.
 */
export function ChiefGroup() {
  const { t } = useTranslation('scenes/profile');
  const { i18n } = useTranslation('settings');
  const { t: tRuntime } = useTranslation('settings/runtime');
  const copy = orchestrationCopy(i18n?.language);
  const notification = useNotification();
  const overview = useSuperAgentStore(s => s.overview);
  const loadError = useSuperAgentStore(s => s.error);
  const ensureSubscribed = useSuperAgentStore(s => s.ensureSubscribed);
  const updateChiefConfig = useSuperAgentStore(s => s.updateChiefConfig);
  const runPatrol = useSuperAgentStore(s => s.runPatrol);
  const refresh = useSuperAgentStore(s => s.refresh);
  const [models, setModels] = useState<AIModelConfig[]>([]);
  const [patrolling, setPatrolling] = useState(false);

  useEffect(() => ensureSubscribed(), [ensureSubscribed]);
  useEffect(() => {
    let active = true;
    void configManager.getOptionalConfig<AIModelConfig[]>('ai.models').then(list => {
      if (active && Array.isArray(list)) setModels(filterSelectableTextChatModels(list));
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  const chief = overview?.chiefConfig;
  const ready = Boolean(
    chief
    && typeof chief.engine === 'string'
    && typeof chief.proactiveEnabled === 'boolean'
    && Number.isSafeInteger(chief.maxConcurrentWriteWorkers)
    && Number.isSafeInteger(chief.maxRetryRounds)
    && Number.isSafeInteger(chief.patrolCooldownSecs),
  );

  const patchField = <K extends keyof ChiefConfigPatch>(key: K, value: ChiefConfigPatch[K]) => (
    updateChiefConfig({ [key]: value })
  );

  const proactive = useSettingsApply<boolean>({
    value: chief?.proactiveEnabled ?? false,
    onCommit: next => patchField('proactiveEnabled', next),
  });
  const engine = useSettingsApply<string>({
    value: chief?.engine ?? '',
    onCommit: next => patchField('engine', next),
  });
  const model = useSettingsApply<string>({
    value: chief?.modelId || FOLLOW_PRIMARY,
    onCommit: next => patchField('modelId', next === FOLLOW_PRIMARY ? '' : next),
  });

  const modelOptions = useMemo(() => {
    const opts = [
      { value: FOLLOW_PRIMARY, label: copy.followPrimary },
      ...models
        .filter((item): item is AIModelConfig & { id: string } => typeof item.id === 'string' && item.id.length > 0)
        .map(item => ({ value: item.id, label: getModelDisplayName(item) })),
    ];
    if (chief?.modelId && !opts.some(opt => opt.value === chief.modelId)) {
      opts.push({ value: chief.modelId, label: chief.modelId });
    }
    return opts;
  }, [chief?.modelId, copy.followPrimary, models]);

  const handlePatrol = async () => {
    setPatrolling(true);
    try {
      const alerts = await runPatrol();
      notification.success(copy.patrolDone(alerts.length));
    } catch {
      notification.error(copy.patrolFailed);
    } finally {
      setPatrolling(false);
    }
  };

  if (!ready || !chief) {
    return (
      <div id="settings-section-chief">
        <SettingsRowGroup title={copy.chiefGroup}>
          {!chief && !loadError ? (
            <ConfigLoadingState label={tRuntime('loading.text')} rows={3} />
          ) : (
            <ConfigRetryState
              message={chief ? copy.chiefIncomplete : tRuntime('loading.failed')}
              retryLabel={tRuntime('loading.retry')}
              onRetry={() => void refresh()}
            />
          )}
        </SettingsRowGroup>
      </div>
    );
  }

  return (
    <div id="settings-section-chief">
      <SettingsRowGroup
        title={copy.chiefGroup}
        note={copy.deltaNote}
        actions={
          <Button size="sm" variant="outline" loading={patrolling} onClick={() => void handlePatrol()}>
            {copy.patrolNow}
          </Button>
        }
      >
        <SettingsRow id="chief.engine" title={copy.engine} feedback={engine}>
          <Select
            size="sm"
            aria-label={copy.engine}
            value={engine.value}
            disabled={engine.pending}
            options={ENGINE_OPTIONS.map(opt => ({ value: opt, label: localizeEngineLabel(opt, t) }))}
            onValueChange={val => {
              const next = String(Array.isArray(val) ? val[0] : val);
              if (next) void engine.apply(next);
            }}
          />
        </SettingsRow>
        <SettingsRow id="chief.model" title={copy.model} width="input" feedback={model}>
          <Select
            size="sm"
            aria-label={copy.model}
            value={model.value}
            disabled={model.pending}
            options={modelOptions}
            onValueChange={val => void model.apply(String(Array.isArray(val) ? val[0] : val))}
          />
        </SettingsRow>
        <SettingsRow id="chief" title={copy.proactive} description={copy.proactiveDesc} width="switch" feedback={proactive}>
          <Switch
            aria-label={copy.proactive}
            checked={proactive.value}
            disabled={proactive.pending}
            onChange={e => void proactive.apply(e.target.checked)}
          />
        </SettingsRow>
        <NumberDraftRow
          id="chief.maxWorkers"
          title={copy.maxWorkers}
          description={copy.maxWorkersHint}
          value={chief.maxConcurrentWriteWorkers}
          min={1}
          max={32}
          onCommit={next => patchField('maxConcurrentWriteWorkers', next)}
        />
        <NumberDraftRow
          id="chief.maxRetries"
          title={copy.maxRetries}
          description={copy.maxRetriesHint}
          value={chief.maxRetryRounds}
          min={0}
          max={5}
          onCommit={next => patchField('maxRetryRounds', next)}
        />
        {proactive.value && (
          <NumberDraftRow
            id="chief.cooldown"
            title={copy.cooldown}
            description={copy.cooldownHint}
            value={chief.patrolCooldownSecs}
            min={30}
            max={86400}
            onCommit={next => patchField('patrolCooldownSecs', next)}
          />
        )}
      </SettingsRowGroup>
    </div>
  );
}
