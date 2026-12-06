import React, { useCallback, useEffect, useState } from 'react';
import { NumberInput, Select } from '@openbitfun/ui';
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
const DEFAULT_MAX_TURN_TOKENS = 20_000_000;

const TOKEN_BUDGET_OPTIONS = [
  { value: '5000000', label: '5M Tokens' },
  { value: '10000000', label: '10M Tokens' },
  { value: '20000000', label: '20M Tokens' },
  { value: '50000000', label: '50M Tokens' },
  { value: '100000000', label: '100M Tokens' },
];

const ExecutionBudgetSection: React.FC = () => {
  const { t } = useTranslation('settings');
  const notification = useNotification();
  const seed = useConfigSeed(['ai.max_rounds', 'ai.max_turn_tokens']);

  const [maxRounds, setMaxRounds] = useState<number>(() => {
    const v = seed.get<number | null>('ai.max_rounds', null);
    return typeof v === 'number' && v >= 1 ? v : DEFAULT_MAX_ROUNDS;
  });
  const [maxTurnTokens, setMaxTurnTokens] = useState<number>(() => {
    const v = seed.get<number | null>('ai.max_turn_tokens', null);
    return typeof v === 'number' && v >= 1_000_000 ? v : DEFAULT_MAX_TURN_TOKENS;
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (seed.loaded) return;
    let active = true;
    void Promise.all([
      configManager.getOptionalConfig<number>('ai.max_rounds'),
      configManager.getOptionalConfig<number>('ai.max_turn_tokens'),
    ])
      .then(([rounds, tokens]) => {
        if (!active) return;
        if (typeof rounds === 'number' && rounds >= 1) setMaxRounds(rounds);
        if (typeof tokens === 'number' && tokens >= 1_000_000) setMaxTurnTokens(tokens);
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

  const saveTokens = useCallback(async (raw: string | number | (string | number)[]) => {
    const parsed = Number.parseInt(String(Array.isArray(raw) ? raw[0] : raw), 10);
    if (!Number.isFinite(parsed) || parsed < 1_000_000) return;
    setMaxTurnTokens(parsed);
    setSaving(true);
    try {
      await configManager.setConfig('ai.max_turn_tokens', parsed);
      notification.success(t('executionBudget.saved', { defaultValue: '已保存执行预算护栏' }));
    } catch (error) {
      log.error('Failed to save ai.max_turn_tokens', error);
      notification.error(t('executionBudget.saveFailed', { defaultValue: '保存执行预算失败' }));
    } finally {
      setSaving(false);
    }
  }, [notification, t]);

  const tokenOptions = TOKEN_BUDGET_OPTIONS.some((o) => Number(o.value) === maxTurnTokens)
    ? TOKEN_BUDGET_OPTIONS
    : [...TOKEN_BUDGET_OPTIONS, { value: String(maxTurnTokens), label: `${Math.round(maxTurnTokens / 1_000_000)}M Tokens` }];

  return (
    <ConfigPageSection
      title={t('executionBudget.title', { defaultValue: '单任务执行预算护栏' })}
      description={t('executionBudget.description', { defaultValue: '限制单轮任务最大推理轮次与 Token 消耗上限，防止异常死循环过度消耗额度' })}
    >
      <ConfigPageRow
        label={t('executionBudget.maxRounds', { defaultValue: '最大推理轮次（max_rounds）' })}
        description={t('executionBudget.maxRoundsDesc', { defaultValue: '默认 128 轮，达到上限后自动暂停并交还控制权' })}
        align="center"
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
      <ConfigPageRow
        label={t('executionBudget.maxTurnTokens', { defaultValue: '单任务 Token 上限（max_turn_tokens）' })}
        description={t('executionBudget.maxTurnTokensDesc', { defaultValue: '默认 20M Tokens，超出预算时强制中断该轮' })}
        align="center"
      >
        <Select
          size="sm"
          value={String(maxTurnTokens)}
          disabled={saving}
          options={tokenOptions}
          onValueChange={(val) => void saveTokens(val)}
        />
      </ConfigPageRow>
    </ConfigPageSection>
  );
};

export default ExecutionBudgetSection;
