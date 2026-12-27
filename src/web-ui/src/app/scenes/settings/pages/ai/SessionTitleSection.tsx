import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Switch } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { ConfigPageRow, ConfigPageSection, ConfigRetryState } from '@/infrastructure/config/components/common';
import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { aiExperienceConfigService, type AIExperienceSettings } from '@/infrastructure/config/services/AIExperienceConfigService';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import type { AIModelConfig, TaskModelSelection, TaskModelsConfig } from '@/infrastructure/config/types';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { useSettingsStore } from '../../settingsStore';
import { settingsCopy } from '../shared/settingsCopy';
import '@/app/scenes/settings/pages/shared/RuntimeSettings.scss';

const log = createLogger('SessionTitleSection');

const DEFAULT_TASK_MODELS: TaskModelsConfig = {
  session_title: { kind: 'fixed', model_id: 'fast' },
  git_commit: { kind: 'fixed', model_id: 'fast' },
};

function normalizeTaskModels(config?: Partial<TaskModelsConfig> | null): TaskModelsConfig {
  return {
    session_title: config?.session_title ?? DEFAULT_TASK_MODELS.session_title,
    git_commit: config?.git_commit ?? DEFAULT_TASK_MODELS.git_commit,
  };
}

/**
 * Toggle for session title generation. Model selection lives exclusively in
 * Models & Providers (`DefaultRoutingGroup`) to avoid duplicate write paths.
 */
export const SessionTitleSection: React.FC = () => {
  const { t, i18n } = useTranslation('settings/models');
  const { error: notifyError } = useNotification();
  const s = (en: string, cn: string, tw: string) => settingsCopy(i18n?.language, en, cn, tw);
  const seed = useConfigSeed(['ai.models', 'ai.task_models']);
  const [cachedSettings] = useState(() => aiExperienceConfigService.getCachedSettings());
  const hasLoaded = useRef(Boolean(cachedSettings && seed.loaded));
  const [isLoading, setIsLoading] = useState(!hasLoaded.current);
  const [loadError, setLoadError] = useState(false);
  const [settings, setSettings] = useState<AIExperienceSettings | null>(cachedSettings);
  const [models, setModels] = useState<AIModelConfig[]>(seed.get<AIModelConfig[] | null>('ai.models', null) ?? []);
  const [taskModels, setTaskModels] = useState<TaskModelsConfig>(() => normalizeTaskModels(seed.get('ai.task_models', DEFAULT_TASK_MODELS)));

  const loadData = useCallback(async () => {
    setIsLoading(!hasLoaded.current);
    setLoadError(false);
    try {
      const [loadedSettings, allModels, taskModelsData] = await Promise.all([
        aiExperienceConfigService.getSettingsAsync({ requireLoaded: true }),
        configManager.getConfig<AIModelConfig[]>('ai.models') || [],
        configManager.getConfig<Partial<TaskModelsConfig>>('ai.task_models'),
      ]);
      setSettings(loadedSettings);
      setModels(allModels ?? []);
      setTaskModels(normalizeTaskModels(taskModelsData));
      hasLoaded.current = true;
    } catch (error) {
      log.error('Failed to load session title config', error);
      setLoadError(true);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!cachedSettings || !seed.loaded) void loadData();
    const unwatchModels = configManager.watch('ai.models', () => void loadData());
    const unwatchTaskModels = configManager.watch('ai.task_models', () => void loadData());
    const unwatchSettings = aiExperienceConfigService.addChangeListener(next => setSettings(next));
    return () => { unwatchModels(); unwatchTaskModels(); unwatchSettings(); };
  }, [cachedSettings, loadData, seed.loaded]);

  const modelSummary = useMemo(() => {
    const selection: TaskModelSelection = taskModels.session_title;
    if (selection.kind === 'inherit') return t('sessionTitle.model.inherit');
    if (selection.model_id === 'fast') return t('sessionTitle.model.fast');
    if (selection.model_id === 'primary') return t('sessionTitle.model.primary');
    return models.find(m => m.id === selection.model_id)?.name ?? selection.model_id;
  }, [models, t, taskModels.session_title]);

  const updateEnabled = async (checked: boolean) => {
    if (!settings) return;
    const previous = settings;
    setSettings({ ...settings, enable_session_title_generation: checked });
    try {
      await aiExperienceConfigService.saveSettings({ enable_session_title_generation: checked });
    } catch (error) {
      log.error('Failed to save session title enable setting', error);
      notifyError(t('sessionTitle.messages.saveFailed'));
      setSettings(previous);
    }
  };

  if (loadError) {
    return (
      <ConfigPageSection className="openbitfun-runtime-settings" data-openbitfun-component="session-title-config" data-openbitfun-part="root" title={t('sessionTitle.title')}>
        <ConfigRetryState message={t('sessionTitle.loadFailedLocked')} retryLabel={t('sessionTitle.retry')} onRetry={() => void loadData()} />
      </ConfigPageSection>
    );
  }

  return (
    <ConfigPageSection className="openbitfun-runtime-settings" data-openbitfun-component="session-title-config" data-openbitfun-part="root" title={t('sessionTitle.title')}>
      <ConfigPageRow label={t('sessionTitle.enable')} align="center">
        <div
          className="openbitfun-runtime-settings__appearance-host"
          data-openbitfun-component="session-title-config"
          data-openbitfun-part="enableControl"
        >
          <Switch
            checked={settings?.enable_session_title_generation ?? false}
            onChange={e => void updateEnabled(e.target.checked)}
            disabled={isLoading || !settings}
            aria-label={t('sessionTitle.title')}
          />
        </div>
      </ConfigPageRow>
      {settings?.enable_session_title_generation ? (
        <ConfigPageRow
          label={t('sessionTitle.model.label')}
          description={s(`Current: ${modelSummary}`, `当前使用：${modelSummary}`, `目前使用：${modelSummary}`)}
          align="center"
        >
          <Button
            size="sm"
            variant="outline"
            onClick={() => useSettingsStore.getState().openDestination(
              { pageId: 'ai.models' },
              getInteractionMotion(),
              { rowId: 'models.sessionTitle', flash: true },
            )}
          >
            {s('Configure in Models', '前往模型与供应商配置', '前往模型與供應商設定')}
          </Button>
        </ConfigPageRow>
      ) : null}
    </ConfigPageSection>
  );
};

export default SessionTitleSection;
