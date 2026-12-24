import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { configAPI } from '@/infrastructure/api/service-api/ConfigAPI';
import '@/app/scenes/settings/pages/shared/RuntimeSettings.scss';
import {
  ConfigLoadingState,
  ConfigPageRow,
  ConfigPageSection,
  ConfigRetryState
} from '@/infrastructure/config/components/common';
import { GlobalPermissionRulesDialog } from '@/infrastructure/config/components/GlobalPermissionRulesDialog';
import { useModelSelectPresentation, type ModelSelectOption } from '@/infrastructure/config/components/ModelSelectPresentation';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import {
  normalizeToolPermissionConfig,
  permissionConfigService,
} from '@/infrastructure/config/services/PermissionConfigService';
import type {
  AIModelConfig,
  DefaultModelsConfig,
  PermissionRule,
  ToolPermissionConfig
} from '@/infrastructure/config/types';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { globalEventBus } from '@/infrastructure/event-bus';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { notificationService } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { Save, Trash2 } from 'lucide-react';
import {
  Button,
  Combobox,
  IconButton,
  Input,
  NumberInput,
  Select,
  Switch
} from '@openbitfun/ui';
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { settingsCopy } from '../shared/settingsCopy';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';
import { SettingsPage } from '../shared/SettingsPage';
const log = createLogger('PermissionsSettingsPage');

type ToolPermissionMode = 'ask' | 'auto' | 'full_access';
const DEFAULT_APPROVAL_MODEL_ID = 'fast';
const DEFAULT_DECISION_MODEL_NAME = 'jev-latest';

const SHOW_PERMISSION_MODE_CONTROL_CONFIG_PATH = 'app.flow_chat.show_permission_mode_control';

interface PermissionSnapshot {
  config: ToolPermissionConfig;
  mode: ToolPermissionMode | 'unset' | 'unrecognized';
}

// Read the preset before normalization: the shared service fills an absent one with
// full_access. Match the daemon's new-session defaults, not a session override.
function readPermissionSnapshot(value: unknown): PermissionSnapshot {
  const raw = value && typeof value === 'object'
    ? value as { policy?: { preset?: unknown }; approval?: { strategy?: unknown } }
    : undefined;
  const stored = raw?.policy?.preset;
  const preset = typeof stored === 'string' ? stored.trim().toLowerCase() : '';
  const fullAccess = ['full_access', 'full-access', 'allow', 'auto_allow', 'auto-allow'].includes(preset);
  const config = normalizeToolPermissionConfig({
    ...raw,
    policy: { ...raw?.policy, preset: fullAccess ? 'full_access' : 'ask' },
  });
  // The chat selector also consumes this projection after a rules-only save.
  // Inactive legacy flags must not turn a fallback into automatic approval.
  if (config.approval?.strategy === 'immediate_allow') config.approval.strategy = 'interactive';
  if (fullAccess) return { config, mode: 'full_access' };
  if (['auto_approve', 'auto-approve', 'auto', 'smart'].includes(preset)) {
    config.interaction.auto_approve_ask = true;
    return { config, mode: 'auto' };
  }
  if (!['ask', 'always_ask', 'always-ask'].includes(preset)) {
    config.interaction.auto_approve_ask = false;
    if (config.approval) config.approval.strategy = 'interactive';
    const unset = stored == null || (typeof stored === 'string' && !preset);
    return { config, mode: unset ? 'unset' : 'unrecognized' };
  }
  const strategy = raw?.approval?.strategy;
  if (config.approval && typeof strategy === 'string' && strategy.toLowerCase() === 'model') {
    config.approval.strategy = 'model';
  }
  const auto = config.approval?.strategy === 'model' || config.interaction.auto_approve_ask;
  return { config, mode: auto ? 'auto' : 'ask' };
}

function normalizeSelectValue(value: string | number | (string | number)[]): string {
  return String(Array.isArray(value) ? (value[0] ?? '') : value);
}

export const PermissionsSection: React.FC = () => {
  const permissionsAnchor = useSettingsSectionAnchor('permissions');
  const { t, i18n } = useTranslation('settings/runtime');
  const language = i18n?.language;
  const copy = useMemo(() => ({
    unset: settingsCopy(language, 'Not set', '未设置', '未設定'),
    unrecognized: settingsCopy(language, 'Unrecognized preset', '无法识别的预设', '無法辨識的預設'),
    fallback: settingsCopy(
      language,
      'New sessions without a permission override default to asking for confirmation.',
      '新会话未单独指定权限模式时，默认需要确认。',
      '新工作階段未另行指定權限模式時，預設需要確認。',
    ),
    credential: settingsCopy(
      language,
      'Saving replaces the API key on the execution host. Only save keys on a host you trust.',
      '保存新值会替换执行主机上的 API Key。请只在可信主机上保存密钥。',
      '儲存新值會取代執行主機上的 API Key。請只在信任的主機上儲存金鑰。',
    ),
    checking: settingsCopy(language, 'Checking API key status…', '正在查询 API Key 状态…', '正在查詢 API Key 狀態…'),
    failed: settingsCopy(language, 'Could not check API key status.', '无法查询 API Key 状态。', '無法查詢 API Key 狀態。'),
  }), [language]);
  const { buildModelOption } = useModelSelectPresentation();
  const subscribeSurface = useCallback(
    (listener: () => void) => (typeof onSurfaceActivated === 'function' ? onSurfaceActivated(listener) : () => {}),
    [],
  );
  const surfaceScope = useSyncExternalStore(subscribeSurface, getActiveSurfaceScope, getActiveSurfaceScope);

  const seed = useConfigSeed(['tool_permissions', 'ai.models', 'ai.default_models', 'ai.decision_model', SHOW_PERMISSION_MODE_CONTROL_CONFIG_PATH]);
  const [isLoading, setIsLoading] = useState(!seed.loaded);

  const [loadError, setLoadError] = useState(false);

  const pageRequestRef = useRef(0);
  const credentialRequestRef = useRef(0);
  const decisionEndpointRequestRef = useRef(0);
  const decisionNameRequestRef = useRef(0);
  const decisionEndpointSavingRef = useRef(false);
  const decisionNameSavingRef = useRef(false);
  const toolPermissionSaveInFlightRef = useRef(false);
  const [permissions, setPermissions] = useState(() => readPermissionSnapshot(seed.get('tool_permissions', undefined)));
  const { config: toolPermissionConfig, mode } = permissions;
  const fallbackMode = mode === 'unset' || mode === 'unrecognized';
  const approvalModelId = toolPermissionConfig.approval?.model_kind === 'chat'
    ? toolPermissionConfig.approval.chat_model_id.trim() || DEFAULT_APPROVAL_MODEL_ID
    : DEFAULT_APPROVAL_MODEL_ID;

  const [configuredModels, setConfiguredModels] = useState<AIModelConfig[]>(() => {
    const raw = seed.get<unknown>('ai.models', null);
    return Array.isArray(raw) ? (raw as AIModelConfig[]) : [];
  });
  const [defaultModels, setDefaultModels] = useState<DefaultModelsConfig>(() => {
    const raw = seed.get<unknown>('ai.default_models', null);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as DefaultModelsConfig) : {};
  });
  const initialDecisionModelName = seed.get<{ model_name?: string } | null>('ai.decision_model', null)?.model_name?.trim() || DEFAULT_DECISION_MODEL_NAME;
  const initialDecisionModelEndpoint = seed.get<{ endpoint?: string } | null>('ai.decision_model', null)?.endpoint?.trim() || 'https://api.typesafe.ai/v1/systemone';
  const [decisionModelName, setDecisionModelName] = useState(initialDecisionModelName);
  const [decisionModelEndpoint, setDecisionModelEndpoint] = useState(initialDecisionModelEndpoint);
  const committedDecisionModelNameRef = useRef(initialDecisionModelName);
  const committedDecisionModelEndpointRef = useRef(initialDecisionModelEndpoint);
  const [decisionModelNameSaving, setDecisionModelNameSaving] = useState(false);
  const [decisionModelEndpointSaving, setDecisionModelEndpointSaving] = useState(false);
  const [decisionModelApiKey, setDecisionModelApiKey] = useState('');
  const [credentialStatus, setCredentialStatus] = useState<boolean | 'checking' | 'error'>('checking');
  const [credentialRetry, setCredentialRetry] = useState(0);
  const [decisionModelCredentialSaving, setDecisionModelCredentialSaving] = useState(false);

  const [permissionConfigSaving, setPermissionConfigSaving] = useState(false);

  const [showPermissionModeControl, setShowPermissionModeControl] = useState(seed.get<boolean | null>(SHOW_PERMISSION_MODE_CONTROL_CONFIG_PATH, true) !== false);

  const [permissionModeControlVisibilitySaving, setPermissionModeControlVisibilitySaving] = useState(false);

  const [isGlobalPermissionRulesDialogOpen, setIsGlobalPermissionRulesDialogOpen] = useState(false);

  const selectableApprovalModels = useMemo(
    () => (Array.isArray(configuredModels) ? configuredModels : []).filter(model => model.enabled && typeof model.id === 'string' && model.id.trim().length > 0),
    [configuredModels],
  );
  const approvalModelOptions = useMemo<ModelSelectOption[]>(() => {
    const modelById = new Map(selectableApprovalModels.map(model => [model.id, model]));
    const primaryModel = defaultModels.primary ? modelById.get(defaultModels.primary) : undefined;
    const fastModel = (defaultModels.fast ? modelById.get(defaultModels.fast) : undefined) ?? primaryModel;
    const roleOption = (role: 'primary' | 'fast', model: AIModelConfig | undefined): ModelSelectOption => {
      const modelOption = model ? buildModelOption(model) : undefined;
      return {
        label: t(`permissionPolicy.approvalModel${role === 'fast' ? 'Fast' : 'Primary'}`),
        value: role,
        description: modelOption
          ? [modelOption.label, modelOption.description].filter(Boolean).join(' · ')
          : t('permissionPolicy.approvalModelNotConfigured'),
        disabled: !model,
      };
    };
    const options = [roleOption('fast', fastModel), roleOption('primary', primaryModel), ...selectableApprovalModels.map(buildModelOption)];
    if (approvalModelId && !options.some(option => option.value === approvalModelId)) {
      options.unshift({
        label: t('permissionPolicy.approvalModelUnavailable', { id: approvalModelId }),
        value: approvalModelId,
        disabled: true,
      });
    }
    return options;
  }, [approvalModelId, buildModelOption, defaultModels, selectableApprovalModels, t]);

  const saveToolPermissionConfig = async (
    nextConfig: ToolPermissionConfig,
    target: 'settings' | 'rules' = 'settings',
  ): Promise<boolean> => {
    if (toolPermissionSaveInFlightRef.current) return false;
    toolPermissionSaveInFlightRef.current = true;
    setPermissionConfigSaving(true);
    try {
      if (target === 'rules') {
        // Editing rules must not persist a projected preset or legacy approval flags.
        await configManager.setConfig('tool_permissions.policy.rules', nextConfig.policy.rules);
        setPermissions(previous => ({ ...previous, config: nextConfig }));
        globalEventBus.emit('permission:config:updated', nextConfig);
      } else {
        await permissionConfigService.saveConfig(nextConfig);
        setPermissions(readPermissionSnapshot(nextConfig));
      }
      notificationService.success(t('messages.saveSuccess'), { duration: 2000 });
      return true;
    } catch (error) {
      log.error('Failed to save tool permission config', error);
      notificationService.error(t('messages.saveFailed'));
      return false;
    } finally {
      toolPermissionSaveInFlightRef.current = false;
      setPermissionConfigSaving(false);
    }
  };

  const handlePermissionModeChange = async (value: string | number | (string | number)[]) => {
    const nextMode = normalizeSelectValue(value);
    if (nextMode !== 'full_access' && nextMode !== 'auto' && nextMode !== 'ask') return;
    if (nextMode === mode) return;
    const previousConfig = toolPermissionConfig;

    if (nextMode === 'full_access') {
      const scope = getActiveSurfaceScope();
      const confirmed = await confirmDanger(
        t('permissionPolicy.fullAccessWarningTitle'),
        t('permissionPolicy.fullAccessWarningMessage'),
        {
          confirmText: t('permissionPolicy.fullAccessConfirm'),
          cancelText: t('permissionPolicy.cancel'),
        },
      );
      if (!confirmed || !scope.isCurrent()) return;
    }

    await saveToolPermissionConfig(
      {
        policy: {
          ...previousConfig.policy,
          preset: nextMode === 'full_access' ? 'full_access' : 'ask',
        },
        interaction: {
          ...previousConfig.interaction,
          auto_approve_ask: nextMode === 'auto',
        },
        approval: {
          ...(previousConfig.approval ?? {
            strategy: 'interactive' as const,
            model_kind: 'chat' as const,
            chat_model_id: '',
            timeout_ms: 30_000,
            on_ask: 'user' as const,
            on_error: 'ask' as const,
          }),
          strategy: nextMode === 'auto' ? 'model' : 'interactive',
          model_kind: previousConfig.approval?.model_kind ?? 'chat',
          chat_model_id: nextMode === 'auto'
            ? (previousConfig.approval?.chat_model_id?.trim() || DEFAULT_APPROVAL_MODEL_ID)
            : (previousConfig.approval?.chat_model_id ?? ''),
        },
      },
    );
  };

  const handleSaveGlobalPermissionRules = async (rules: PermissionRule[]): Promise<boolean> => {
    const previousConfig = toolPermissionConfig;
    return saveToolPermissionConfig(
      { ...previousConfig, policy: { ...previousConfig.policy, rules } },
      'rules',
    );
  };

  const handlePermissionModeControlVisibilityChange = async (visible: boolean) => {
    const previousVisibility = showPermissionModeControl;
    setShowPermissionModeControl(visible);
    setPermissionModeControlVisibilitySaving(true);
    try {
      await configManager.setConfig(SHOW_PERMISSION_MODE_CONTROL_CONFIG_PATH, visible);
      notificationService.success(t('messages.saveSuccess'), { duration: 2000 });
    } catch (error) {
      log.error('Failed to save permission mode control visibility', error);
      setShowPermissionModeControl(previousVisibility);
      notificationService.error(t('messages.saveFailed'));
    } finally {
      setPermissionModeControlVisibilitySaving(false);
    }
  };

  const handleApprovalModelChange = (value: string | number | (string | number)[]) => {
    const nextModelId = normalizeSelectValue(value);
    const previousConfig = toolPermissionConfig;
    const approval = previousConfig.approval ?? {
      strategy: 'model' as const,
      model_kind: 'chat' as const,
      chat_model_id: '',
      timeout_ms: 30_000,
      on_ask: 'user' as const,
      on_error: 'ask' as const,
    };
    void saveToolPermissionConfig({
      ...previousConfig,
      approval: {
        ...approval,
        strategy: 'model',
        model_kind: 'chat',
        chat_model_id: nextModelId,
      },
    });
  };

  const handleDecisionModelEndpointBlur = async () => {
    if (decisionEndpointSavingRef.current) return;
    const previous = committedDecisionModelEndpointRef.current;
    const endpoint = decisionModelEndpoint.trim();
    if (!endpoint) {
      setDecisionModelEndpoint(previous);
      return;
    }
    if (endpoint === previous) {
      if (decisionModelEndpoint !== previous) setDecisionModelEndpoint(previous);
      return;
    }
    const scope = getActiveSurfaceScope();
    const requestId = ++decisionEndpointRequestRef.current;
    decisionEndpointSavingRef.current = true;
    setDecisionModelEndpointSaving(true);
    try {
      await configManager.setConfig('ai.decision_model.endpoint', endpoint);
      if (!scope.isCurrent() || requestId !== decisionEndpointRequestRef.current) return;
      committedDecisionModelEndpointRef.current = endpoint;
      setDecisionModelEndpoint(endpoint);
      notificationService.success(t('messages.saveSuccess'), { duration: 2000 });
    } catch (error) {
      if (!scope.isCurrent() || requestId !== decisionEndpointRequestRef.current) return;
      setDecisionModelEndpoint(previous);
      log.error('Failed to save decision-model endpoint', error);
      notificationService.error(t('messages.saveFailed'));
    } finally {
      decisionEndpointSavingRef.current = false;
      if (scope.isCurrent()) setDecisionModelEndpointSaving(false);
    }
  };

  const handleDecisionModelNameBlur = async () => {
    if (decisionNameSavingRef.current) return;
    const previous = committedDecisionModelNameRef.current;
    const modelName = decisionModelName.trim();
    if (!modelName) {
      setDecisionModelName(previous);
      return;
    }
    if (modelName === previous) {
      if (decisionModelName !== previous) setDecisionModelName(previous);
      return;
    }
    const scope = getActiveSurfaceScope();
    const requestId = ++decisionNameRequestRef.current;
    decisionNameSavingRef.current = true;
    setDecisionModelNameSaving(true);
    try {
      await configManager.setConfig('ai.decision_model.model_name', modelName);
      if (!scope.isCurrent() || requestId !== decisionNameRequestRef.current) return;
      committedDecisionModelNameRef.current = modelName;
      setDecisionModelName(modelName);
      notificationService.success(t('messages.saveSuccess'), { duration: 2000 });
    } catch (error) {
      if (!scope.isCurrent() || requestId !== decisionNameRequestRef.current) return;
      setDecisionModelName(previous);
      log.error('Failed to save decision-model name', error);
      notificationService.error(t('messages.saveFailed'));
    } finally {
      decisionNameSavingRef.current = false;
      if (scope.isCurrent()) setDecisionModelNameSaving(false);
    }
  };

  const handleDecisionModelApiKeySave = async () => {
    if (typeof credentialStatus !== 'boolean' || decisionModelCredentialSaving || !decisionModelApiKey.trim()) return;
    const scope = getActiveSurfaceScope();
    const requestId = ++credentialRequestRef.current;
    setDecisionModelCredentialSaving(true);
    try {
      const status = await configAPI.saveDecisionModelCredential(decisionModelApiKey);
      if (!scope.isCurrent() || requestId !== credentialRequestRef.current) return;
      if (status?.configured !== true) {
        setCredentialStatus('error');
        throw new Error('Unconfirmed decision-model credential save');
      }
      setDecisionModelApiKey('');
      setCredentialStatus(status.configured);
      notificationService.success(t('messages.saveSuccess'), { duration: 2000 });
    } catch {
      if (!scope.isCurrent() || requestId !== credentialRequestRef.current) return;
      // Save error or lost ack leaves host credential state unknown; force recheck.
      setCredentialStatus('error');
      log.error('Failed to save decision-model API key');
      notificationService.error(t('messages.saveFailed'));
    } finally {
      if (scope.isCurrent()) setDecisionModelCredentialSaving(false);
    }
  };

  const handleDecisionModelApiKeyClear = async () => {
    if (credentialStatus !== true || decisionModelCredentialSaving) return;
    const scope = getActiveSurfaceScope();
    const requestId = ++credentialRequestRef.current;
    setDecisionModelCredentialSaving(true);
    try {
      const status = await configAPI.clearDecisionModelCredential();
      if (!scope.isCurrent() || requestId !== credentialRequestRef.current) return;
      if (status?.configured !== false) {
        setCredentialStatus('error');
        throw new Error('Unconfirmed decision-model credential clear');
      }
      setCredentialStatus(status.configured);
      setDecisionModelApiKey('');
      notificationService.success(t('messages.saveSuccess'), { duration: 2000 });
    } catch {
      if (!scope.isCurrent() || requestId !== credentialRequestRef.current) return;
      setCredentialStatus('error');
      log.error('Failed to clear decision-model API key');
      notificationService.error(t('messages.saveFailed'));
    } finally {
      if (scope.isCurrent()) setDecisionModelCredentialSaving(false);
    }
  };

  const loadPageData = useCallback(async () => {
    const scope = getActiveSurfaceScope();
    const requestId = ++pageRequestRef.current;
    setIsLoading(true);
    setLoadError(false);
    try {
      const [permissionConfig, models, loadedDefaultModels, decisionModel, permissionModeVisible] = await Promise.all([
        configManager.getOptionalConfig<unknown>('tool_permissions'),
        configManager.getOptionalConfig<AIModelConfig[]>('ai.models'),
        configManager.getOptionalConfig<DefaultModelsConfig>('ai.default_models'),
        configManager.getOptionalConfig<{ endpoint?: string; model_name?: string }>('ai.decision_model'),
        configManager.getOptionalConfig<boolean>(SHOW_PERMISSION_MODE_CONTROL_CONFIG_PATH),
      ]);
      if (requestId !== pageRequestRef.current || !scope.isCurrent()) return;
      setPermissions(readPermissionSnapshot(permissionConfig));
      setConfiguredModels(Array.isArray(models) ? models : []);
      setDefaultModels(loadedDefaultModels && typeof loadedDefaultModels === 'object' && !Array.isArray(loadedDefaultModels) ? loadedDefaultModels : {});
      const nextName = decisionModel?.model_name?.trim() || DEFAULT_DECISION_MODEL_NAME;
      const nextEndpoint = decisionModel?.endpoint?.trim() || 'https://api.typesafe.ai/v1/systemone';
      committedDecisionModelNameRef.current = nextName;
      committedDecisionModelEndpointRef.current = nextEndpoint;
      setDecisionModelName(nextName);
      setDecisionModelEndpoint(nextEndpoint);
      setShowPermissionModeControl(permissionModeVisible !== false);
    } catch (error) {
      if (requestId !== pageRequestRef.current || !scope.isCurrent()) return;
      log.error('Failed to load settings page data', { error });
      setLoadError(true);
    } finally {
      if (requestId === pageRequestRef.current && scope.isCurrent()) setIsLoading(false);
    }
  }, []);
  useEffect(() => {
    if (!seed.loaded) void loadPageData();
    return () => { pageRequestRef.current += 1; };
  }, [loadPageData, seed.loaded]);

  // Credential presence is not part of the five ordinary configuration snapshots.
  useEffect(() => {
    const scope = surfaceScope;
    const requestId = ++credentialRequestRef.current;
    let cancelled = false;
    const readStatus = async () => {
      setCredentialStatus('checking');
      try {
        const status = await configAPI.getDecisionModelCredentialStatus();
        if (cancelled || requestId !== credentialRequestRef.current || !scope.isCurrent()) return;
        setCredentialStatus(typeof status?.configured === 'boolean' ? status.configured : 'error');
      } catch {
        if (!cancelled && requestId === credentialRequestRef.current && scope.isCurrent()) setCredentialStatus('error');
      }
    };
    void readStatus();
    return () => {
      cancelled = true;
      credentialRequestRef.current += 1;
    };
  }, [credentialRetry, surfaceScope]);

  return (
    <div id={permissionsAnchor} className="openbitfun-runtime-settings__permissions-section" data-openbitfun-view="permissions">
      {loadError ? (
        <ConfigRetryState message={t('loading.failed')} retryLabel={t('loading.retry')} onRetry={() => void loadPageData()} />
      ) : isLoading ? (
        <ConfigLoadingState label={t('loading.text')} />
      ) : <>
        <ConfigPageSection
          title={t('permissionPolicy.sectionTitle')}
          description={t('permissionPolicy.sectionDescription')}
        >
          <ConfigPageRow
            label={t('permissionPolicy.mode')}
            description={fallbackMode ? copy.fallback : `${mode === 'full_access'
              ? t('permissionPolicy.fullAccessDescription')
              : mode === 'auto'
                ? t('permissionPolicy.autoApproveDescription')
                : t('permissionPolicy.askDescription')} ${t('permissionPolicy.modeDescription')}`}
            align="center"
          >
            <div className="openbitfun-runtime-settings__row-control" data-openbitfun-component="runtime-settings" data-openbitfun-part="control">
              <Select
                size="sm"
                value={fallbackMode ? '' : mode}
                placeholder={mode === 'unrecognized' ? copy.unrecognized : copy.unset}
                options={[
                  { value: 'ask', label: t('permissionPolicy.ask') },
                  { value: 'auto', label: t('permissionPolicy.autoApprove') },
                  { value: 'full_access', label: t('permissionPolicy.fullAccess') },
                ]}
                disabled={permissionConfigSaving}
                onValueChange={handlePermissionModeChange}
              />
            </div>
          </ConfigPageRow>
          <ConfigPageRow
            label={t('permissionPolicy.showInChatInput')}
            description={t('permissionPolicy.showInChatInputDescription')}
            align="center"
          >
            <div className="openbitfun-runtime-settings__row-control">
              <Switch
                checked={showPermissionModeControl}
                disabled={permissionModeControlVisibilitySaving}
                onChange={event => void handlePermissionModeControlVisibilityChange(event.target.checked)}
              />
            </div>
          </ConfigPageRow>
          <ConfigPageRow
            label={t('permissionPolicy.globalRules')}
            description={t('permissionPolicy.globalRulesDescription')}
            align="center"
          >
            <div className="openbitfun-runtime-settings__row-control" data-openbitfun-component="runtime-settings" data-openbitfun-part="control">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={permissionConfigSaving}
                onClick={() => setIsGlobalPermissionRulesDialogOpen(true)}
              >
                {t('permissionPolicy.manageGlobalRules')}
              </Button>
            </div>
          </ConfigPageRow>
        </ConfigPageSection>

        {mode === 'auto' && (
        <ConfigPageSection
          title={t('permissionPolicy.automaticApprovalSectionTitle')}
          description={t('permissionPolicy.automaticApprovalSectionDescription')}
        >
          <ConfigPageRow
            label={t('permissionPolicy.approvalModelKind')}
            align="center"
          >
            <div className="openbitfun-runtime-settings__row-control" data-openbitfun-component="runtime-settings" data-openbitfun-part="control">
              <Select
                size="sm"
                value={toolPermissionConfig.approval?.model_kind ?? 'chat'}
                options={[
                  { value: 'chat', label: t('permissionPolicy.chatModel') },
                  { value: 'decision', label: t('permissionPolicy.decisionModel') },
                ]}
                disabled={permissionConfigSaving}
                onValueChange={(value) => {
                  const kind = String(Array.isArray(value) ? value[0] : value) === 'decision' ? 'decision' : 'chat';
                  const approval = toolPermissionConfig.approval ?? {
                    strategy: 'model' as const,
                    model_kind: 'chat' as const,
                    chat_model_id: approvalModelId.trim() || DEFAULT_APPROVAL_MODEL_ID,
                    timeout_ms: 30_000,
                    on_ask: 'user' as const,
                    on_error: 'ask' as const,
                  };
                  void saveToolPermissionConfig({
                    ...toolPermissionConfig,
                    approval: {
                      ...approval,
                      strategy: 'model',
                      model_kind: kind,
                    },
                  });
                }}
              />
            </div>
          </ConfigPageRow>
          {toolPermissionConfig.approval?.model_kind !== 'decision' ? (
            <ConfigPageRow
              label={t('permissionPolicy.approvalModel')}
              align="center"
            >
              <div className="openbitfun-runtime-settings__row-control" data-openbitfun-component="runtime-settings" data-openbitfun-part="control">
                <Combobox
                  size="sm"
                  value={approvalModelId}
                  placeholder={t('permissionPolicy.approvalModelPlaceholder')}
                  options={approvalModelOptions}
                  disabled={permissionConfigSaving || approvalModelOptions.length === 0}
                  onValueChange={handleApprovalModelChange}
                />
              </div>
            </ConfigPageRow>
          ) : (
            <>
              <ConfigPageRow
                label={t('permissionPolicy.decisionModelName')}
                align="center"
              >
                <div className="openbitfun-runtime-settings__row-control">
                  <Input
                    size="sm"
                    value={decisionModelName}
                    disabled={permissionConfigSaving || decisionModelNameSaving}
                    onChange={event => setDecisionModelName(event.target.value)}
                    onBlur={() => void handleDecisionModelNameBlur()}
                  />
                </div>
              </ConfigPageRow>
              <ConfigPageRow
                label={t('permissionPolicy.decisionModelEndpoint')}
                description={t('permissionPolicy.decisionModelEndpointDescription')}
                align="center"
              >
                <div className="openbitfun-runtime-settings__row-control">
                  <Input
                    size="sm"
                    value={decisionModelEndpoint}
                    disabled={permissionConfigSaving || decisionModelEndpointSaving}
                    onChange={event => setDecisionModelEndpoint(event.target.value)}
                    onBlur={() => void handleDecisionModelEndpointBlur()}
                  />
                </div>
              </ConfigPageRow>
              <ConfigPageRow
                label={t('permissionPolicy.decisionModelApiKey')}
                description={copy.credential}
                align="center"
                className="openbitfun-runtime-settings__decision-model-credential-row"
              >
                <div className="openbitfun-runtime-settings__row-control openbitfun-runtime-settings__decision-model-credential">
                  {credentialStatus === 'checking' ? (
                    <span role="status">{copy.checking}</span>
                  ) : credentialStatus === 'error' ? (
                    <>
                      <span role="alert">{copy.failed}</span>
                      <Button type="button" size="sm" variant="outline" onClick={() => setCredentialRetry(count => count + 1)}>
                        {t('loading.retry')}
                      </Button>
                    </>
                  ) : (
                    <>
                      <div className="openbitfun-runtime-settings__decision-model-credential-input">
                        <Input
                          size="sm"
                          type="password"
                          autoComplete="off"
                          value={decisionModelApiKey}
                          placeholder={credentialStatus
                            ? t('permissionPolicy.decisionModelApiKeyConfigured')
                            : `${t('permissionPolicy.approvalModelNotConfigured')} · ${t('permissionPolicy.decisionModelApiKeyPlaceholder')}`}
                          disabled={permissionConfigSaving || decisionModelCredentialSaving}
                          onChange={event => setDecisionModelApiKey(event.target.value)}
                        />
                      </div>
                      <IconButton
                        type="button"
                        size="sm"
                        variant="outline"
                        icon={<Save size={15} />}
                        aria-label={t('permissionPolicy.saveDecisionModelApiKey')}
                        title={t('permissionPolicy.saveDecisionModelApiKey')}
                        disabled={permissionConfigSaving || decisionModelCredentialSaving || !decisionModelApiKey.trim()}
                        onClick={() => void handleDecisionModelApiKeySave()}
                      />
                      {credentialStatus && (
                        <IconButton
                          type="button"
                          size="sm"
                          variant="quiet"
                          tone="danger"
                          icon={<Trash2 size={15} />}
                          aria-label={t('permissionPolicy.clearDecisionModelApiKey')}
                          title={t('permissionPolicy.clearDecisionModelApiKey')}
                          disabled={permissionConfigSaving || decisionModelCredentialSaving}
                          onClick={() => void handleDecisionModelApiKeyClear()}
                        />
                      )}
                    </>
                  )}
                </div>
              </ConfigPageRow>
            </>
          )}
          <ConfigPageRow
            label={t('permissionPolicy.approvalTimeout')}
            description={t('permissionPolicy.approvalTimeoutDescription')}
            align="center"
          >
            <div className="openbitfun-runtime-settings__row-control" data-openbitfun-component="runtime-settings" data-openbitfun-part="control">
              <NumberInput
                size="sm"
                variant="compact"
                value={Math.round((toolPermissionConfig.approval?.timeout_ms ?? 30_000) / 1000)}
                min={1}
                max={300}
                step={1}
                unit={t('permissionPolicy.seconds')}
                disabled={permissionConfigSaving}
                onValueChange={(value) => {
                  const approval = toolPermissionConfig.approval;
                  if (!approval) return;
                  void saveToolPermissionConfig({ ...toolPermissionConfig, approval: { ...approval, timeout_ms: value * 1000 } });
                }}
              />
            </div>
          </ConfigPageRow>
          <ConfigPageRow
            label={t('permissionPolicy.onAsk')}
            description={t('permissionPolicy.onAskDescription')}
            align="center"
          >
            <Select
              size="sm"
              value={toolPermissionConfig.approval?.on_ask ?? 'user'}
              options={[
                { value: 'user', label: t('permissionPolicy.askUser') },
                { value: 'reject', label: t('permissionPolicy.reject') },
              ]}
              disabled={permissionConfigSaving}
              onValueChange={(value) => {
                const approval = toolPermissionConfig.approval;
                if (!approval) return;
                const onAsk = String(Array.isArray(value) ? value[0] : value) === 'reject' ? 'reject' : 'user';
                void saveToolPermissionConfig({ ...toolPermissionConfig, approval: { ...approval, on_ask: onAsk } });
              }}
            />
          </ConfigPageRow>
          <ConfigPageRow
            label={t('permissionPolicy.onError')}
            description={t('permissionPolicy.onErrorDescription')}
            align="center"
          >
            <Select
              size="sm"
              value={toolPermissionConfig.approval?.on_error ?? 'ask'}
              options={[
                { value: 'ask', label: t('permissionPolicy.askUser') },
                { value: 'reject', label: t('permissionPolicy.reject') },
              ]}
              disabled={permissionConfigSaving}
              onValueChange={(value) => {
                const approval = toolPermissionConfig.approval;
                if (!approval) return;
                const onError = String(Array.isArray(value) ? value[0] : value) === 'reject' ? 'reject' : 'ask';
                void saveToolPermissionConfig({ ...toolPermissionConfig, approval: { ...approval, on_error: onError } });
              }}
            />
          </ConfigPageRow>
        </ConfigPageSection>
        )}

        <GlobalPermissionRulesDialog
          isOpen={isGlobalPermissionRulesDialogOpen}
          rules={toolPermissionConfig.policy.rules}
          isSaving={permissionConfigSaving}
          onSave={handleSaveGlobalPermissionRules}
          onClose={() => setIsGlobalPermissionRulesDialogOpen(false)}
        />

      </>}
    </div>
  );
};

const PermissionsSettingsPage: React.FC = () => (
  <SettingsPage pageId="ai.execution" className="openbitfun-runtime-settings" data-openbitfun-component="runtime-settings" data-openbitfun-part="root" data-openbitfun-view="permissions">
    <PermissionsSection />
  </SettingsPage>
);

export default PermissionsSettingsPage;
