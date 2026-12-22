import React, { useCallback, useEffect, useState } from 'react';
import { NumberInput } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import {
  ConfigLoadingState,
  ConfigRetryState,
  ConfigPageRow,
  ConfigPageSection,
} from '@/infrastructure/config/components/common';
import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';

import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { settingsCopy } from '../shared/settingsCopy';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';

const log = createLogger('ExecutionBudgetSection');
const DEFAULT_MAX_ROUNDS = 128;

const ExecutionBudgetSection: React.FC = () => {
  const { t: tRuntime } = useTranslation('settings/runtime');
  const { t, i18n } = useTranslation('settings');
  const notification = useNotification();
  const seed = useConfigSeed(['ai.max_rounds']);

  const [maxRounds, setMaxRounds] = useState<number>(() => {
    const v = seed.get<number | null>('ai.max_rounds', null);
    return typeof v === 'number' && v >= 1 ? v : DEFAULT_MAX_ROUNDS;
  });
  const [saving, setSaving] = useState(false);

  const [loading, setLoading] = useState(!seed.loaded);
  const [loadError, setLoadError] = useState(false);
  const [attempt, retry] = useState(0);
  const [status, setStatus] = useState<'error' | 'saved' | null>(null);
  const anchor = useSettingsSectionAnchor('execution-budget', !loading && !loadError);

  useEffect(() => {
    if (seed.loaded) return;
    setLoading(true);
    setLoadError(false);
    let active = true;
    void configManager
      .getOptionalConfig<number>('ai.max_rounds')
      .then((rounds) => {
        if (!active) return;
        if (typeof rounds === 'number' && rounds >= 1) setMaxRounds(rounds);
      })
      .catch(() => { if (active) setLoadError(true); })
      .finally(() => { if (active) setLoading(false); });
    return () => {
      active = false;
    };
  }, [attempt, seed.loaded]);

  const saveRounds = useCallback(async (val: number) => {
    if (saving || loading || loadError || !Number.isFinite(val)) return;
    const scope = getActiveSurfaceScope();
    const next = Math.max(1, Math.min(500, Math.round(val)));
    if (next === maxRounds) return;
    setMaxRounds(next);
    setSaving(true);
    try {
      await configManager.setConfig('ai.max_rounds', next);
      if (!scope.isCurrent()) return;
      setStatus('saved');
      notification.success(t('executionBudget.saved', { defaultValue: '已保存执行预算护栏' }));
    } catch (error) {
      if (!scope.isCurrent()) return;
      setMaxRounds(maxRounds);
      setStatus('error');
      log.error('Failed to save ai.max_rounds', error);
      notification.error(t('executionBudget.saveFailed', { defaultValue: '保存执行预算失败' }));
    } finally {
      if (scope.isCurrent()) setSaving(false);
    }
  }, [loadError, loading, maxRounds, notification, saving, t]);

  if (loading) return <ConfigLoadingState label={tRuntime('loading.text')} rows={1} />;
  if (loadError) return <ConfigRetryState message={tRuntime('loading.failed')} retryLabel={tRuntime('loading.retry')} onRetry={() => retry(n => n + 1)} />;

  return (
    <ConfigPageSection
      id={anchor}
      description={settingsCopy(i18n?.language, 'Auto-save · New sessions only', '自动保存 · 新会话生效', '自動儲存 · 新工作階段生效')}
      extra={<span role="status">{saving ? t('changeStatus.saving') : status && t(`changeStatus.${status}`)}</span>}
      title={t('executionBudget.title', { defaultValue: '单任务执行预算护栏' })}
    >
      <ConfigPageRow
        label={t('executionBudget.maxRounds', { defaultValue: '最大推理轮次' })}
        hint={t('executionBudget.maxRoundsDesc', { defaultValue: '达到上限后自动暂停并交还控制权（ai.max_rounds，对新会话生效）' })}
        align="center"
        compact
      >
        <NumberInput
          size="sm"
          variant="compact"
          value={maxRounds}
          min={1}
          max={500}
          step={8}
          disabled={saving}
          onValueChange={(val) => void saveRounds(val)}
        />
      </ConfigPageRow>
    </ConfigPageSection>
  );
};

export default ExecutionBudgetSection;
