import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import {
  Button,
  ConfirmDialog,
  Dialog,
  DialogBody,
  DialogClose,
  DialogHeader,
  DialogTitle,
  Icon,
  MenuPopover,
  Switch,
  type MenuEntry,
} from '@openbitfun/ui';
import { FolderOpen, RotateCcw } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';

import { agentAPI } from '@/infrastructure/api/service-api/AgentAPI';
import { workspaceAPI } from '@/infrastructure/api/service-api/WorkspaceAPI';
import {
  MemoryEmbeddingSettings,
  MemoryWorkbenchPanel,
} from '@/features/memory-workbench';
import {
  ConfigPageRow,
  ConfigPageSection,
  ConfigPageSectionStack
} from '@/infrastructure/config/components/common';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import type { MemoriesConfig as MemoriesConfigShape } from '@/infrastructure/config/types';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';

const log = createLogger('MemorySettings');

const DEFAULT_MEMORIES_CONFIG: MemoriesConfigShape = {
  generate_memories: false,
  generate_for_btw_sessions: false,
  use_memories: false,
  external_context_policy: 'clear_tool_results',
  max_raw_memories_for_consolidation: 64,
  max_unused_days: 30,
  max_rollout_age_days: 10,
  max_rollouts_per_startup: 5,
  max_rollouts_scan_limit: 2000,
  min_rollout_idle_hours: 6,
  phase1_max_concurrency: 1,
  phase1_retry_backoff_minutes: 60,
  phase1_lease_seconds: 60 * 60,
  phase2_lease_seconds: 60 * 60,
  phase2_success_cooldown_seconds: 6 * 60 * 60,
  phase2_retry_delay_seconds: 60 * 60,
  extract_model: null,
  consolidation_model: null,
};

function normalizeMemoriesConfig(config: Partial<MemoriesConfigShape> | null | undefined): MemoriesConfigShape {
  const normalized = {
    ...DEFAULT_MEMORIES_CONFIG,
    ...(config ?? {}),
  };
  return {
    generate_memories: normalized.generate_memories,
    generate_for_btw_sessions: normalized.generate_for_btw_sessions,
    use_memories: normalized.use_memories,
    external_context_policy: normalized.external_context_policy,
    max_raw_memories_for_consolidation: normalized.max_raw_memories_for_consolidation,
    max_unused_days: normalized.max_unused_days,
    max_rollout_age_days: Math.min(normalized.max_rollout_age_days, normalized.max_unused_days),
    max_rollouts_per_startup: normalized.max_rollouts_per_startup,
    max_rollouts_scan_limit: normalized.max_rollouts_scan_limit,
    min_rollout_idle_hours: normalized.min_rollout_idle_hours,
    phase1_max_concurrency: normalized.phase1_max_concurrency,
    phase1_retry_backoff_minutes: normalized.phase1_retry_backoff_minutes,
    phase1_lease_seconds: normalized.phase1_lease_seconds,
    phase2_lease_seconds: normalized.phase2_lease_seconds,
    phase2_success_cooldown_seconds: normalized.phase2_success_cooldown_seconds,
    phase2_retry_delay_seconds: normalized.phase2_retry_delay_seconds,
    extract_model: normalized.extract_model,
    consolidation_model: normalized.consolidation_model,
  };
}

const MemorySettingsSection: React.FC<{ initialWorkbenchOpen?: boolean }> = ({ initialWorkbenchOpen = false }) => {
  const { t } = useTranslation('settings/memory');
  const { t: tSettings } = useTranslation('settings');
  const { error: notifyError, success: notifySuccess } = useNotification();
  const seed = useConfigSeed(['memories']);
  const hasLoaded = useRef(seed.loaded);
  const [loading, setLoading] = useState(!seed.loaded);
  const [loadFailed, setLoadFailed] = useState(false);
  const [config, setConfig] = useState<MemoriesConfigShape>(() => normalizeMemoriesConfig(seed.get('memories', DEFAULT_MEMORIES_CONFIG)));
  const [savingKey, setSavingKey] = useState<keyof MemoriesConfigShape | null>(null);
  const [actionBusy, setActionBusy] = useState<'reset-settings' | 'open-directory' | 'reset-memory' | null>(null);
  const [resetMemoryConfirmOpen, setResetMemoryConfirmOpen] = useState(false);
  const [resetSettingsConfirmOpen, setResetSettingsConfirmOpen] = useState(false);
  const [workbenchOpen, setWorkbenchOpen] = useState(initialWorkbenchOpen);
  const [actionMenuOpen, setActionMenuOpen] = useState(false);
  const actionMenuAnchorRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (initialWorkbenchOpen) setWorkbenchOpen(true);
  }, [initialWorkbenchOpen]);

  const loadData = useCallback(async () => {
    setLoading(!hasLoaded.current);
    setLoadFailed(false);
    try {
      const loadedConfig = await configManager.getConfig<Partial<MemoriesConfigShape>>('memories');
      setConfig(normalizeMemoriesConfig(loadedConfig));
      hasLoaded.current = true;
    } catch (error) {
      log.error('Failed to load memories config', error);
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!seed.loaded) void loadData();
  }, [loadData, seed.loaded]);

  const updateMemoryEnabled = useCallback(async (enabled: boolean) => {
    const previous = config;
    const next = {
      ...config,
      generate_memories: enabled,
      use_memories: enabled,
    };
    setSavingKey('generate_memories');
    setConfig(next);
    try {
      const persisted = await configManager.updateConfig<Partial<MemoriesConfigShape>>(
        'memories',
        current => ({
          ...normalizeMemoriesConfig(current),
          generate_memories: enabled,
          use_memories: enabled,
        }),
      );
      setConfig(normalizeMemoriesConfig(persisted));
      notifySuccess(t('messages.saved'));
    } catch (error) {
      log.error('Failed to save memory enabled state', error);
      setConfig(previous);
      notifyError(error instanceof Error ? error.message : t('messages.saveFailed'));
    } finally {
      setSavingKey(null);
    }
  }, [config, notifyError, notifySuccess, t]);

  const handleResetSettings = useCallback(async () => {
    setResetSettingsConfirmOpen(false);
    setActionBusy('reset-settings');
    try {
      await configManager.resetConfig('memories');
      await loadData();
      notifySuccess(t('messages.settingsReset'));
    } catch (error) {
      log.error('Failed to reset memories settings', error);
      notifyError(error instanceof Error ? error.message : t('messages.settingsResetFailed'));
    } finally {
      setActionBusy(null);
    }
  }, [loadData, notifyError, notifySuccess, t]);

  const handleOpenMemoryDirectory = useCallback(async () => {
    setActionBusy('open-directory');
    try {
      const paths = await agentAPI.getMemoryPaths();
      await workspaceAPI.revealInExplorer(paths.memoriesRootDir);
    } catch (error) {
      log.error('Failed to open memory directory', error);
      notifyError(error instanceof Error ? error.message : t('messages.openDirectoryFailed'));
    } finally {
      setActionBusy(null);
    }
  }, [notifyError, t]);

  const handleResetMemory = useCallback(async () => {
    setResetMemoryConfirmOpen(false);
    setActionBusy('reset-memory');
    try {
      await agentAPI.resetMemory();
      notifySuccess(t('messages.memoryReset'));
    } catch (error) {
      log.error('Failed to reset memory', error);
      notifyError(error instanceof Error ? error.message : t('messages.memoryResetFailed'));
    } finally {
      setActionBusy(null);
    }
  }, [notifyError, notifySuccess, t]);

  const actionMenuItems = useMemo<MenuEntry[]>(() => [
    {
      id: 'open-directory',
      label: t('actions.openDirectory'),
      icon: <FolderOpen size={16} />,
      disabled: actionBusy !== null,
      onSelect: () => { void handleOpenMemoryDirectory(); },
    },
    {
      id: 'reset-settings',
      label: t('actions.resetSettings'),
      icon: <RotateCcw size={16} />,
      disabled: actionBusy !== null,
      onSelect: () => setResetSettingsConfirmOpen(true),
    },
    {
      id: 'separator-danger',
      label: '',
      separator: true,
    },
    {
      id: 'clear-memory',
      label: t('actions.resetMemory'),
      icon: <Icon name="delete" size="sm" />,
      tone: 'danger',
      disabled: actionBusy !== null,
      onSelect: () => setResetMemoryConfirmOpen(true),
    },
  ], [actionBusy, handleOpenMemoryDirectory, t]);

  const sectionAnchor = useSettingsSectionAnchor('memory', !loading);
  const workbenchAnchor = useSettingsSectionAnchor('memory-workbench', !loading && !loadFailed);

  if (loading || loadFailed) {
    return (
      <div id={sectionAnchor}
        className="openbitfun-memories-config"
        data-openbitfun-component="config"
        data-openbitfun-part="root"
      >
        <ConfigPageSectionStack>
          {loading ? (
            <ConfigLoadingState label={t('messages.loading')} />
          ) : (
            <ConfigRetryState
              message={t('messages.loadFailedLocked')}
              retryLabel={t('messages.retry')}
              onRetry={() => void loadData()}
            />
          )}
        </ConfigPageSectionStack>
      </div>
    );
  }

  const memoryEnabled = config.generate_memories && config.use_memories;

  return (
    <div id={sectionAnchor}
      className="openbitfun-memories-config"
      data-openbitfun-component="config"
      data-openbitfun-part="root"
    >
      <ConfigPageSectionStack>
        <ConfigPageSection
          title={t('sections.basic.title')}
        >
          <ConfigPageRow
            label={t('fields.memoryEnabled.label')}
            description={t('fields.memoryEnabled.description')}
            align="center"
          >
            <Switch
              checked={memoryEnabled}
              onChange={(event) => void updateMemoryEnabled(event.target.checked)}
              disabled={savingKey === 'generate_memories' || savingKey === 'use_memories'}
            />
          </ConfigPageRow>

          <ConfigPageRow
            label={t('fields.memoryActions.label')}
            description={t('fields.memoryActions.description')}
            align="center"
          >
            <>
              <Button
                ref={actionMenuAnchorRef}
                type="button"
                variant="outline"
                size="sm"
                trailingIcon={<Icon name="chevron-down" size="sm" />}
                onClick={() => setActionMenuOpen((open) => !open)}
                loading={actionBusy !== null}
                disabled={actionBusy !== null}
                aria-label={t('fields.memoryActions.label')}
                aria-haspopup="menu"
                aria-expanded={actionMenuOpen}
              >
                {t('actions.manage')}
              </Button>
              <MenuPopover
                items={actionMenuItems}
                open={actionMenuOpen}
                onClose={() => setActionMenuOpen(false)}
                anchorRef={actionMenuAnchorRef}
                placement="bottom"
                aria-label={t('fields.memoryActions.label')}
              />
            </>
          </ConfigPageRow>
        </ConfigPageSection>

        <ConfigPageSection
          title={t('sections.embedding.title')}
        >
          <MemoryEmbeddingSettings />
        </ConfigPageSection>

        <ConfigPageSection
          id={workbenchAnchor}
          title={t('sections.workbench.title')}
          description={t('sections.workbench.description')}
        >
          <ConfigPageRow
            label={tSettings('memoryExtra.openWorkbenchLabel', { defaultValue: '浏览、检索与管理长期记忆条目' })}
            description={tSettings('memoryExtra.openWorkbenchDesc', { defaultValue: '在独立工作台窗口中查看全局与助理记忆，支持语义搜索、编辑与遗忘' })}
            align="center"
          >
            <Button size="sm" variant="primary" onClick={() => setWorkbenchOpen(true)}>
              {tSettings('memoryExtra.openWorkbenchBtn', { defaultValue: '打开记忆工作台' })}
            </Button>
          </ConfigPageRow>
        </ConfigPageSection>
      </ConfigPageSectionStack>
      <Dialog open={workbenchOpen} onOpenChange={setWorkbenchOpen} size="xl">
        <DialogHeader>
          <DialogTitle>{t('sections.workbench.title')}</DialogTitle>
          <DialogClose />
        </DialogHeader>
        <DialogBody>
          <MemoryWorkbenchPanel />
        </DialogBody>
      </Dialog>
      <ConfirmDialog
        open={resetSettingsConfirmOpen}
        onOpenChange={() => setResetSettingsConfirmOpen(false)}
        onConfirm={() => void handleResetSettings()}
        title={t('actions.resetSettingsConfirmTitle')}
        message={t('actions.resetSettingsConfirm')}
        type="warning"
        confirmText={t('actions.resetSettingsConfirmAction')}
      />
      <ConfirmDialog
        open={resetMemoryConfirmOpen}
        onOpenChange={() => setResetMemoryConfirmOpen(false)}
        onConfirm={() => void handleResetMemory()}
        title={t('actions.resetMemory')}
        message={t('actions.resetMemoryConfirm')}
        type="warning"
        confirmDanger
        confirmText={t('actions.resetMemoryConfirmAction')}
      />
    </div>
  );
};

export default MemorySettingsSection;
