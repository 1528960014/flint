import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, NumberInput, Select, Switch } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import {
  ENGINE_OPTIONS,
  localizeEngineLabel,
  useSuperAgentStore,
} from '@/core/super-agent';
import {
  ConfigPageRow,
  ConfigPageSection,
} from '@/infrastructure/config/components/common';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { filterSelectableTextChatModels } from '@/infrastructure/config/services/modelCategory';
import { getModelDisplayName } from '@/infrastructure/config/services/modelConfigs';
import type { AIModelConfig } from '@/infrastructure/config/types';
import { useNotification } from '@/shared/notification-system';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';

const FOLLOW_PRIMARY_VALUE = '__follow_primary__';

const ChiefOrchestrationSection: React.FC = () => {
  const { t } = useTranslation('scenes/profile');
  const { t: tSettings } = useTranslation('settings');
  const notification = useNotification();
  const anchorId = useSettingsSectionAnchor('chief');
  const overview = useSuperAgentStore((s) => s.overview);
  const ensureSubscribed = useSuperAgentStore((s) => s.ensureSubscribed);
  const updateChiefConfig = useSuperAgentStore((s) => s.updateChiefConfig);
  const runPatrol = useSuperAgentStore((s) => s.runPatrol);

  useEffect(() => ensureSubscribed(), [ensureSubscribed]);

  const chief = overview?.chiefConfig;
  const [engine, setEngine] = useState(chief?.engine ?? 'standard');
  const [modelId, setModelId] = useState(chief?.modelId ?? '');
  const [maxWriteWorkers, setMaxWriteWorkers] = useState(chief?.maxConcurrentWriteWorkers ?? 4);
  const [maxRetryRounds, setMaxRetryRounds] = useState(chief?.maxRetryRounds ?? 2);
  const [proactiveEnabled, setProactiveEnabled] = useState(chief?.proactiveEnabled ?? true);
  const [patrolCooldownSecs, setPatrolCooldownSecs] = useState(chief?.patrolCooldownSecs ?? 300);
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

  useEffect(() => {
    if (!chief) return;
    setEngine(chief.engine);
    setModelId(chief.modelId ?? '');
    setMaxWriteWorkers(chief.maxConcurrentWriteWorkers);
    setMaxRetryRounds(chief.maxRetryRounds);
    setProactiveEnabled(chief.proactiveEnabled);
    if (typeof chief.patrolCooldownSecs === 'number') {
      setPatrolCooldownSecs(chief.patrolCooldownSecs);
    }
  }, [chief]);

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

  const handleSave = useCallback(async () => {
    setSaving(true);
    try {
      await updateChiefConfig({
        engine,
        modelId: modelId.trim(),
        maxConcurrentWriteWorkers: Math.max(1, Math.min(12, Math.round(maxWriteWorkers))),
        maxRetryRounds: Math.max(1, Math.min(5, Math.round(maxRetryRounds))),
        proactiveEnabled,
        patrolCooldownSecs: Math.max(30, Math.min(3600, Math.round(patrolCooldownSecs))),
      });
      notification.success(tSettings('chiefOrchestration.saved', { defaultValue: '已保存 Chief 总控编排配置' }));
    } catch {
      notification.error(tSettings('chiefOrchestration.saveFailed', { defaultValue: '保存 Chief 编排配置失败' }));
    } finally {
      setSaving(false);
    }
  }, [engine, maxRetryRounds, maxWriteWorkers, modelId, notification, patrolCooldownSecs, proactiveEnabled, tSettings, updateChiefConfig]);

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

  return (
    <ConfigPageSection
      id={anchorId}
      title={tSettings('chiefOrchestration.title', { defaultValue: 'Super-Agent Chief 总控编排' })}
      description={tSettings('chiefOrchestration.description', { defaultValue: '配置总控引擎、默认模型、并发写 Worker 上限与主动巡检' })}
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
            if (next) setEngine(next);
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
            setModelId(next === FOLLOW_PRIMARY_VALUE ? '' : next);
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
          onChange={(e) => setProactiveEnabled(e.target.checked)}
        />
      </ConfigPageRow>
      <ConfigPageRow label={tSettings('chiefOrchestration.maxWriteWorkers', { defaultValue: '最大并发写 Worker 数' })} align="center">
        <NumberInput
          size="sm"
          variant="compact"
          value={maxWriteWorkers}
          min={1}
          max={12}
          step={1}
          disabled={saving}
          onValueChange={(val) => setMaxWriteWorkers(Math.round(val))}
        />
      </ConfigPageRow>
      <ConfigPageRow label={tSettings('chiefOrchestration.maxRetryRounds', { defaultValue: '失败最大重试轮次' })} align="center">
        <NumberInput
          size="sm"
          variant="compact"
          value={maxRetryRounds}
          min={1}
          max={5}
          step={1}
          disabled={saving}
          onValueChange={(val) => setMaxRetryRounds(Math.round(val))}
        />
      </ConfigPageRow>
      {proactiveEnabled && (
        <ConfigPageRow label={tSettings('chiefOrchestration.patrolCooldown', { defaultValue: '主动巡检冷却时间' })} align="center">
          <NumberInput
            size="sm"
            variant="compact"
            value={patrolCooldownSecs}
            min={30}
            max={3600}
            step={30}
            unit="s"
            disabled={saving}
            onValueChange={(val) => setPatrolCooldownSecs(Math.round(val))}
          />
        </ConfigPageRow>
      )}
      <ConfigPageRow label={tSettings('chiefOrchestration.applyLabel', { defaultValue: '应用 Chief 编排更改' })} align="center">
        <Button size="sm" variant="primary" loading={saving} onClick={() => void handleSave()}>
          {tSettings('chiefOrchestration.save', { defaultValue: '保存编排配置' })}
        </Button>
      </ConfigPageRow>
    </ConfigPageSection>
  );
};

export default ChiefOrchestrationSection;
