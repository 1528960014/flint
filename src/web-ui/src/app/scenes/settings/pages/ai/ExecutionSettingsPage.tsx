import ChiefOrchestrationSection from './ChiefOrchestrationSection';
import ExecutionBudgetSection from './ExecutionBudgetSection';
import { PermissionsSection } from './PermissionsSettingsPage';
import SubagentModelOverrideSection from './SubagentModelOverrideSection';
import { AutomationSection } from '../tools/AutomationSettingsPage';
import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import '@/app/scenes/settings/pages/shared/RuntimeSettings.scss';
import {
  ConfigLoadingState,
  ConfigPageRow,
  ConfigPageSection,
  ConfigRetryState,
} from '@/infrastructure/config/components/common';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { useSceneStore } from '@/app/stores/sceneStore';
import { notificationService } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { Icon, IconButton, NumberInput, Tooltip } from '@openbitfun/ui';
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { settingsCopy } from '../shared/settingsCopy';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';
import { SettingsPage } from '../shared/SettingsPage';

const log = createLogger('ExecutionSettingsPage');

const DEFAULT_SUBAGENT_MAX_CONCURRENCY = 4;
const SUBAGENT_MAX_CONCURRENCY_LIMIT = 16;

const ExecutionSettingsPage: React.FC = () => {
  const { t, i18n } = useTranslation('settings/runtime');
  const { t: tSettings } = useTranslation('settings');
  const { t: tTools } = useTranslation('settings/agentic-tools');
  const seed = useConfigSeed(['ai.subagent_max_concurrency']);
  const [subagentMaxConcurrency, setSubagentMaxConcurrency] = useState<number>(() => {
    const raw = seed.get<number | null>('ai.subagent_max_concurrency', null);
    return typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(SUBAGENT_MAX_CONCURRENCY_LIMIT, Math.max(1, Math.round(raw)))
      : DEFAULT_SUBAGENT_MAX_CONCURRENCY;
  });
  const [clampedFromValue, setClampedFromValue] = useState<number | null>(() => {
    const raw = seed.get<number | null>('ai.subagent_max_concurrency', null);
    return typeof raw === 'number' && Number.isFinite(raw) && Math.round(raw) > SUBAGENT_MAX_CONCURRENCY_LIMIT
      ? Math.round(raw)
      : null;
  });
  const [isLoading, setIsLoading] = useState(!seed.loaded);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<'error' | 'saved' | null>(null);
  const subagentsAnchor = useSettingsSectionAnchor('subagents', !isLoading && !loadError);

  const loadPageData = useCallback(async () => {
    setIsLoading(true);
    setLoadError(false);
    try {
      const value = await configManager.getOptionalConfig<number>('ai.subagent_max_concurrency');
      if (typeof value === 'number' && Number.isFinite(value)) {
        const rounded = Math.round(value);
        setSubagentMaxConcurrency(
          Math.min(SUBAGENT_MAX_CONCURRENCY_LIMIT, Math.max(1, rounded)),
        );
        setClampedFromValue(rounded > SUBAGENT_MAX_CONCURRENCY_LIMIT ? rounded : null);
      } else {
        setSubagentMaxConcurrency(DEFAULT_SUBAGENT_MAX_CONCURRENCY);
        setClampedFromValue(null);
      }
    } catch (error) {
      log.error('Failed to load execution settings', error);
      setLoadError(true);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!seed.loaded) {
      void loadPageData();
    } else {
      setIsLoading(false);
    }
  }, [loadPageData, seed.loaded]);

  const handleSubagentMaxConcurrencyChange = async (input: number) => {
    if (saving || !Number.isFinite(input)) return;
    const scope = getActiveSurfaceScope();
    const value = Math.min(SUBAGENT_MAX_CONCURRENCY_LIMIT, Math.max(1, Math.round(input)));
    const previous = subagentMaxConcurrency;
    setSubagentMaxConcurrency(value);
    setSaving(true);
    try {
      await configManager.setConfig('ai.subagent_max_concurrency', value);
      if (!scope.isCurrent()) return;
      setClampedFromValue(null);
      setStatus('saved');
      notificationService.success(tTools('messages.saveSuccess'), { duration: 2000 });
    } catch (error) {
      if (!scope.isCurrent()) return;
      setStatus('error');
      log.error('Failed to save subagent_max_concurrency', error);
      setSubagentMaxConcurrency(previous);
      notificationService.error(
        `${tTools('messages.saveFailed')}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (scope.isCurrent()) setSaving(false);
    }
  };

  const isZh = i18n?.language?.startsWith('zh');
  const askAiPrompt = isZh
    ? '帮我查看当前的 Chief 编排、最大推理轮次与子代理并发配置，并按我的日常工作流给一份优化建议。'
    : 'Inspect my current Chief orchestration, max turns, and subagent concurrency settings and recommend improvements.';

  return (
    <SettingsPage
      pageId="ai.execution"
      hideSubtitle
      askAiPrompt={askAiPrompt}
      className="openbitfun-runtime-settings"
      data-openbitfun-component="runtime-settings"
      data-openbitfun-part="root"
      data-openbitfun-view="execution"
    >
      {loadError ? (
        <ConfigRetryState
          message={t('loading.failed')}
          retryLabel={t('loading.retry')}
          onRetry={() => void loadPageData()}
        />
      ) : isLoading ? (
        <ConfigLoadingState label={t('loading.text')} />
      ) : (
        <>
          <PermissionsSection />

          <ChiefOrchestrationSection />

          <ExecutionBudgetSection />

          <ConfigPageSection
            id={subagentsAnchor}
            title={tTools('section.subagents.title')}
            description={settingsCopy(i18n?.language, 'Concurrency: auto-save · Restart to apply', '并发上限自动保存 · 重启应用后生效', '並行上限自動儲存 · 重新啟動後生效')}
            extra={(
              <Tooltip content={tTools('config.subagentModelSettings')}>
                <IconButton
                  type="button"
                  size="sm"
                  className="openbitfun-runtime-settings__subagent-model-settings"
                  aria-label={tTools('config.subagentModelSettings')}
                  icon={<Icon name="settings" size="sm" />}
                  onClick={() => useSceneStore.getState().openScene('agents')}
                />
              </Tooltip>
            )}
          >
            <ConfigPageRow
              label={tTools('config.subagentMaxConcurrency')}
              hint={
                clampedFromValue !== null
                  ? `${isZh
                    ? '内置引擎单会话并行子代理上限（默认 4，重启应用后生效）'
                    : 'Maximum concurrent subagents per session (default 4, takes effect after restart)'} · ${settingsCopy(
                    i18n?.language,
                    `Saved value ${clampedFromValue} exceeds host cap; effective limit is ${SUBAGENT_MAX_CONCURRENCY_LIMIT}.`,
                    `已保存值为 ${clampedFromValue}，当前按宿主上限 ${SUBAGENT_MAX_CONCURRENCY_LIMIT} 生效。`,
                    `已儲存值為 ${clampedFromValue}，目前依主機上限 ${SUBAGENT_MAX_CONCURRENCY_LIMIT} 生效。`,
                  )}`
                  : isZh
                    ? '内置引擎单会话并行子代理上限（默认 4，重启应用后生效）'
                    : 'Maximum concurrent subagents per session (default 4, takes effect after restart)'
              }
              align="center"
              compact
            >
              <div
                className="openbitfun-runtime-settings__row-control"
                data-openbitfun-component="runtime-settings"
                data-openbitfun-part="control"
              >
                <span role="status">{saving ? tSettings('changeStatus.saving') : status && tSettings(`changeStatus.${status}`)}</span>
                <NumberInput
                  value={subagentMaxConcurrency}
                  onValueChange={(val) => void handleSubagentMaxConcurrencyChange(val)}
                  min={1}
                  max={SUBAGENT_MAX_CONCURRENCY_LIMIT}
                  step={1}
                  size="sm"
                  variant="compact"
                  disabled={saving}
                />
              </div>
            </ConfigPageRow>
            <SubagentModelOverrideSection />
          </ConfigPageSection>

          <AutomationSection />
        </>
      )}
    </SettingsPage>
  );
};

export default ExecutionSettingsPage;
