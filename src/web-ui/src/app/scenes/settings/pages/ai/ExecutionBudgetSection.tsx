import React, { useCallback, useEffect, useState } from 'react';
import { NumberInput } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import {
  ConfigPageRow,
  ConfigPageSection,
} from '@/infrastructure/config/components/common';
import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';

const log = createLogger('ExecutionBudgetSection');
const DEFAULT_MAX_ROUNDS = 128;

const ExecutionBudgetSection: React.FC = () => {
  const { t } = useTranslation('settings');
  const notification = useNotification();
  const seed = useConfigSeed(['ai.max_rounds']);

  const [maxRounds, setMaxRounds] = useState<number>(() => {
    const v = seed.get<number | null>('ai.max_rounds', null);
    return typeof v === 'number' && v >= 1 ? v : DEFAULT_MAX_ROUNDS;
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (seed.loaded) return;
    let active = true;
    void configManager
      .getOptionalConfig<number>('ai.max_rounds')
      .then((rounds) => {
        if (!active) return;
        if (typeof rounds === 'number' && rounds >= 1) setMaxRounds(rounds);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [seed.loaded]);

  const saveRounds = useCallback(async (val: number) => {
    const next = Math.max(1, Math.min(500, Math.round(val)));
    setMaxRounds(next);
    setSaving(true);
    try {
      await configManager.setConfig('ai.max_rounds', next);
      notification.success(t('executionBudget.saved', { defaultValue: '已保存执行预算护栏' }));
    } catch (error) {
      log.error('Failed to save ai.max_rounds', error);
      notification.error(t('executionBudget.saveFailed', { defaultValue: '保存执行预算失败' }));
    } finally {
      setSaving(false);
    }
  }, [notification, t]);

  return (
    <ConfigPageSection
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
