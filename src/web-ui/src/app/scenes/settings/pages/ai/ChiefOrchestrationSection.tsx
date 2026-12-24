import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, NumberInput, Select, Switch } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import {
  type ChiefConfigPatch,
  ENGINE_OPTIONS,
  localizeEngineLabel,
  useSuperAgentStore,
} from '@/core/super-agent';
import {
  ConfigLoadingState,
  ConfigRetryState,
  ConfigPageRow,
  ConfigPageSection,
} from '@/infrastructure/config/components/common';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { filterSelectableTextChatModels } from '@/infrastructure/config/services/modelCategory';
import { getModelDisplayName } from '@/infrastructure/config/services/modelConfigs';
import type { AIModelConfig } from '@/infrastructure/config/types';
import { useNotification } from '@/shared/notification-system';
import { useSettingsDraft } from '@/infrastructure/config/settingsDraftRegistry';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { settingsCopy } from '../shared/settingsCopy';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';

const FOLLOW_PRIMARY_VALUE = '__follow_primary__';

const ChiefOrchestrationSection: React.FC = () => {
  const { t } = useTranslation('scenes/profile');
  const { t: tSettings, i18n } = useTranslation('settings');
  const { t: tRuntime } = useTranslation('settings/runtime');
  const notification = useNotification();
  const overview = useSuperAgentStore((s) => s.overview);
  const ensureSubscribed = useSuperAgentStore((s) => s.ensureSubscribed);
  const updateChiefConfig = useSuperAgentStore((s) => s.updateChiefConfig);
  const runPatrol = useSuperAgentStore((s) => s.runPatrol);

  useEffect(() => ensureSubscribed(), [ensureSubscribed]);

  const chief = overview?.chiefConfig;
  const loadError = useSuperAgentStore(s => s.error);
  const refresh = useSuperAgentStore(s => s.refresh);
  const [changes, setChanges] = useState<ChiefConfigPatch>({});
  const [failed, setFailed] = useState(false);
  const dirty = Object.keys(changes).length > 0;
  const modelId = changes.modelId ?? chief?.modelId;
  const [models, setModels] = useState<AIModelConfig[]>([]);
  const [saving, setSaving] = useState(false);
  const [patrolling, setPatrolling] = useState(false);

  useEffect(() => {
    let active = true;
    void configManager
      .getOptionalConfig<AIModelConfig[]>('ai.models')
      .then((list) => {
        if (active && Array.isArray(list)) {
          setModels(filterSelectableTextChatModels(list));
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  // Keep only user edits. A patrol refresh can change unrelated fields while editing.
  function edit<K extends keyof ChiefConfigPatch>(key: K, value: ChiefConfigPatch[K]) {
    if (!chief || saving) return;
    setFailed(false);
    setChanges(previous => {
      const next = { ...previous, [key]: value };
      if (value === (chief[key] ?? '')) delete next[key];
      return next;
    });
  }

  const modelOptions = useMemo(() => {
    const opts = [
      {
        value: FOLLOW_PRIMARY_VALUE,
        label: tSettings('chiefOrchestration.followPrimary', { defaultValue: '跟随主力默认模型' }),
      },
      ...models
        .filter((m): m is AIModelConfig & { id: string } => typeof m.id === 'string' && m.id.length > 0)
        .map((m) => ({
          value: m.id,
          label: getModelDisplayName(m),
        })),
    ];
    if (modelId && !opts.some((opt) => opt.value === modelId)) {
      opts.push({ value: modelId, label: modelId });
    }
    return opts;
  }, [modelId, models, tSettings]);

  const ready = !!chief && typeof chief.engine === 'string'
    && typeof chief.proactiveEnabled === 'boolean' && Number.isSafeInteger(chief.maxConcurrentWriteWorkers)
    && Number.isSafeInteger(chief.maxRetryRounds) && Number.isSafeInteger(chief.patrolCooldownSecs);
  const anchorId = useSettingsSectionAnchor('chief', ready);
  const handleSave = async () => {
    if (!ready || saving) return false;
    if (!dirty) return true;
    const scope = getActiveSurfaceScope();
    setSaving(true);
    setFailed(false);
    try {
      await updateChiefConfig(changes);
      if (!scope.isCurrent()) return false;
      setChanges({});
      notification.success(tSettings('chiefOrchestration.saved'));
      return true;
    } catch {
      if (scope.isCurrent()) {
        setFailed(true);
        notification.error(tSettings('chiefOrchestration.saveFailed'));
      }
      return false;
    } finally {
      if (scope.isCurrent()) setSaving(false);
    }
  };
  const discard = () => {
    if (saving) return;
    setChanges({});
    setFailed(false);
  };
  useSettingsDraft({
    id: 'ai.execution.chief', pageId: 'ai.execution', label: tSettings('chiefOrchestration.title'),
    dirty, saving, save: handleSave, discard,
  });

  const handlePatrol = useCallback(async () => {
    setPatrolling(true);
    try {
      const alerts = await runPatrol();
      notification.success(
        tSettings('chiefOrchestration.patrolDone', {
          count: alerts.length,
          defaultValue: `巡检完成，发现 ${alerts.length} 条提醒`,
        }),
      );
    } catch {
      notification.error(tSettings('chiefOrchestration.patrolFailed', { defaultValue: '主动巡检执行失败' }));
    } finally {
      setPatrolling(false);
    }
  }, [notification, runPatrol, tSettings]);

  if (!ready) {
    if (!chief) {
      return loadError
        ? <ConfigRetryState message={tRuntime('loading.failed')} retryLabel={tRuntime('loading.retry')} onRetry={() => void refresh()} />
        : <ConfigLoadingState label={tRuntime('loading.text')} rows={4} />;
    }
    return (
      <ConfigPageSection
        id={anchorId}
        title={tSettings('chiefOrchestration.title', { defaultValue: 'Super-Agent Chief 总控编排' })}
        description={settingsCopy(
          i18n?.language,
          'Chief configuration returned by this host is incomplete and cannot be edited here.',
          '当前宿主返回的 Chief 配置字段不完整，暂不支持在此编辑。',
          '目前主機回傳的 Chief 設定欄位不完整，暫不支援在此編輯。',
        )}
      >
        <ConfigPageRow
          label={settingsCopy(i18n?.language, 'Configuration unavailable', '配置不可编辑', '設定無法編輯')}
          align="center"
        >
          <Button size="sm" variant="outline" onClick={() => void refresh()}>
            {tRuntime('loading.retry')}
          </Button>
        </ConfigPageRow>
      </ConfigPageSection>
    );
  }

  const { engine, maxConcurrentWriteWorkers: maxWriteWorkers, maxRetryRounds,
    proactiveEnabled, patrolCooldownSecs } = { ...chief, ...changes };
  return (
    <ConfigPageSection
      id={anchorId}
      title={tSettings('chiefOrchestration.title', { defaultValue: 'Super-Agent Chief 总控编排' })}
      description={settingsCopy(i18n?.language, 'Manual save · Applies when saved', '手动保存 · 保存后应用', '手動儲存 · 儲存後套用')}
      extra={(
        <Button size="sm" variant="outline" loading={patrolling} onClick={() => void handlePatrol()}>
          {tSettings('chiefOrchestration.patrolNow', { defaultValue: '立即巡检' })}
        </Button>
      )}
    >
      <ConfigPageRow label={tSettings('chiefOrchestration.engine', { defaultValue: 'Chief 执行引擎' })} align="center">
        <Select
          size="sm"
          value={engine}
          disabled={saving}
          options={ENGINE_OPTIONS.map((opt) => ({
            value: opt,
            label: localizeEngineLabel(opt, t),
          }))}
          onValueChange={(raw) => {
            const next = String(Array.isArray(raw) ? raw[0] : raw);
            if (next) edit('engine', next);
          }}
        />
      </ConfigPageRow>
      <ConfigPageRow label={tSettings('chiefOrchestration.model', { defaultValue: 'Chief 默认模型' })} align="center">
        <Select
          size="sm"
          value={modelId || FOLLOW_PRIMARY_VALUE}
          disabled={saving}
          options={modelOptions}
          onValueChange={(raw) => {
            const next = String(Array.isArray(raw) ? raw[0] : raw);
            edit('modelId', next === FOLLOW_PRIMARY_VALUE ? '' : next);
          }}
        />
      </ConfigPageRow>
      <ConfigPageRow
        label={tSettings('chiefOrchestration.proactivePatrol', { defaultValue: '启用主动巡检（Proactive Patrol）' })}
        description={tSettings('chiefOrchestration.proactivePatrolDesc', { defaultValue: '定期检测跨助理写冲突、停滞 Worker 与待汇总审批' })}
        align="center"
      >
        <Switch
          checked={proactiveEnabled}
          disabled={saving}
          onChange={(e) => edit('proactiveEnabled', e.target.checked)}
        />
      </ConfigPageRow>
      <ConfigPageRow label={tSettings('chiefOrchestration.maxWriteWorkers', { defaultValue: '最大并发写 Worker 数' })} align="center">
        <NumberInput
          size="sm"
          variant="compact"
          value={maxWriteWorkers}
          min={1}
          max={32}
          step={1}
          disabled={saving}
          onValueChange={(val) => edit('maxConcurrentWriteWorkers', Math.round(val))}
        />
      </ConfigPageRow>
      <ConfigPageRow label={tSettings('chiefOrchestration.maxRetryRounds', { defaultValue: '失败最大重试轮次' })} align="center">
        <NumberInput
          size="sm"
          variant="compact"
          value={maxRetryRounds}
          min={0}
          max={5}
          step={1}
          disabled={saving}
          onValueChange={(val) => edit('maxRetryRounds', Math.round(val))}
        />
      </ConfigPageRow>
      {proactiveEnabled && (
        <ConfigPageRow label={tSettings('chiefOrchestration.patrolCooldown', { defaultValue: '主动巡检冷却时间' })} align="center">
          <NumberInput
            size="sm"
            variant="compact"
            value={patrolCooldownSecs}
            min={30}
            step={30}
            unit="s"
            disabled={saving}
            onValueChange={(val) => edit('patrolCooldownSecs', Math.round(val))}
          />
        </ConfigPageRow>
      )}
      <ConfigPageRow
        label={tSettings('chiefOrchestration.applyLabel', { defaultValue: '应用 Chief 编排更改' })}
        align="center"
        data-settings-search-preserve="true"
      >
        <span role="status">{tSettings(saving ? 'changeStatus.saving' : failed ? 'changeStatus.error' : dirty ? 'changeStatus.unsaved' : 'changeStatus.saved')}</span>
        {dirty && <Button size="sm" variant="outline" disabled={saving} onClick={discard}>{tSettings('changeActions.discard')}</Button>}
        <Button size="sm" variant="primary" disabled={!dirty || saving} loading={saving} onClick={() => void handleSave()}>
          {tSettings('chiefOrchestration.save', { defaultValue: '保存编排配置' })}
        </Button>
      </ConfigPageRow>
    </ConfigPageSection>
  );
};

export default ChiefOrchestrationSection;
