import { useCallback, useEffect, useRef, useState } from 'react';
import { Select, Switch } from '@openbitfun/ui';
import { Cpu, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import { GlobalPermissionRulesDialog } from '@/infrastructure/config/components/GlobalPermissionRulesDialog';
import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { permissionConfigService } from '@/infrastructure/config/services/PermissionConfigService';
import type { AIModelConfig, DefaultModelsConfig, PermissionRule, ToolPermissionConfig } from '@/infrastructure/config/types';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { globalEventBus } from '@/infrastructure/event-bus';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { notificationService } from '@/shared/notification-system';
import { labels } from '../../catalog/labels';
import { useSettingsStore } from '../../settingsStore';
import type { SettingsPageProps } from '../../settingsTypes';
import { useSettingsApply } from '../../hooks/useSettingsApply';
import { openHome, useRoute } from '../navigation';
import { SettingsDrillRow, SettingsPageHeader, SettingsRow, SettingsRowGroup, SettingsSubPage } from '../primitives';
import { permissionsCopy } from './copy';
import { DecisionModelSubPage } from './DecisionModelSubPage';
import {
  buildModeUpdate,
  DEFAULT_DECISION_MODEL_ENDPOINT,
  DEFAULT_DECISION_MODEL_NAME,
  HOOKS_CONFIG_PATH,
  readPermissionSnapshot,
  SHOW_PERMISSION_CONTROL_PATH,
  type HooksSafetyShape,
  type ToolPermissionMode,
} from './permissionState';

export const DECISION_SUBPAGE = 'decision-model';

/**
 * Permissions & Security v2: strictly 2 overview cards + 2 drill targets.
 * Preserves 12/23 P1 contracts: honest unset/unrecognized state, never auto-writes on load,
 * rules-only save path, and independent credential status checks.
 */
export default function PermissionsPage(_props: SettingsPageProps) {
  const { t, i18n } = useTranslation('settings/runtime');
  const copy = permissionsCopy(i18n?.language);
  const navLabels = labels(i18n?.language);
  const route = useRoute();
  const seed = useConfigSeed([
    'tool_permissions', 'ai.models', 'ai.default_models', 'ai.decision_model',
    SHOW_PERMISSION_CONTROL_PATH, HOOKS_CONFIG_PATH,
  ]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(seed.loaded ? 'ready' : 'loading');
  const [snapshot, setSnapshot] = useState(() => readPermissionSnapshot(seed.get('tool_permissions', undefined)));
  const [models, setModels] = useState<AIModelConfig[]>(() => seed.get<AIModelConfig[] | null>('ai.models', null) ?? []);
  const [defaults, setDefaults] = useState<DefaultModelsConfig>(() => seed.get<DefaultModelsConfig | null>('ai.default_models', null) ?? {});
  const [decisionName, setDecisionName] = useState(() => seed.get<{ model_name?: string } | null>('ai.decision_model', null)?.model_name?.trim() || DEFAULT_DECISION_MODEL_NAME);
  const [decisionEndpoint, setDecisionEndpoint] = useState(() => seed.get<{ endpoint?: string } | null>('ai.decision_model', null)?.endpoint?.trim() || DEFAULT_DECISION_MODEL_ENDPOINT);
  const [showControl, setShowControl] = useState(() => seed.get<boolean | null>(SHOW_PERMISSION_CONTROL_PATH, true) !== false);
  const [hooksCfg, setHooksCfg] = useState<HooksSafetyShape | null>(() => {
    const raw = seed.get<Partial<HooksSafetyShape> | null>(HOOKS_CONFIG_PATH, null);
    return raw && typeof raw === 'object' ? { enabled: true, project_hooks_enabled: false, ...raw } : null;
  });
  const [hooksLoadFailed, setHooksLoadFailed] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [rulesSaving, setRulesSaving] = useState(false);
  const savingRef = useRef(false);

  const load = useCallback(async () => {
    const scope = getActiveSurfaceScope();
    setStatus('loading');
    try {
      const [perm, m, d, dm, show] = await Promise.all([
        configManager.getOptionalConfig<unknown>('tool_permissions'),
        configManager.getOptionalConfig<AIModelConfig[]>('ai.models'),
        configManager.getOptionalConfig<DefaultModelsConfig>('ai.default_models'),
        configManager.getOptionalConfig<{ model_name?: string; endpoint?: string }>('ai.decision_model'),
        configManager.getOptionalConfig<boolean>(SHOW_PERMISSION_CONTROL_PATH),
      ]);
      let nextHooks: HooksSafetyShape | null = null;
      let nextHooksFailed = false;
      try {
        const rawHooks = await configManager.getOptionalConfig<Partial<HooksSafetyShape>>(HOOKS_CONFIG_PATH);
        if (rawHooks === null || rawHooks === undefined) {
          nextHooks = { enabled: true, project_hooks_enabled: false };
        } else if (typeof rawHooks === 'object') {
          nextHooks = { enabled: true, project_hooks_enabled: false, ...rawHooks };
        } else {
          nextHooksFailed = true;
        }
      } catch {
        nextHooksFailed = true;
      }
      if (!scope.isCurrent()) return;
      setSnapshot(readPermissionSnapshot(perm));
      setModels(m ?? []);
      setDefaults(d ?? {});
      setDecisionName(dm?.model_name?.trim() || DEFAULT_DECISION_MODEL_NAME);
      setDecisionEndpoint(dm?.endpoint?.trim() || DEFAULT_DECISION_MODEL_ENDPOINT);
      setShowControl(show !== false);
      setHooksCfg(nextHooks);
      setHooksLoadFailed(nextHooksFailed);
      setStatus('ready');
    } catch {
      if (scope.isCurrent()) setStatus('error');
    }
  }, []);

  useEffect(() => { if (!seed.loaded) void load(); }, [load, seed.loaded]);

  const saveConfig = useCallback(async (next: ToolPermissionConfig, target: 'settings' | 'rules' | 'approval' = 'settings') => {
    if (savingRef.current) return false;
    savingRef.current = true;
    try {
      if (target === 'rules') {
        await configManager.setConfig('tool_permissions.policy.rules', next.policy.rules);
        setSnapshot(prev => ({ ...prev, config: next }));
        globalEventBus.emit('permission:config:updated', next);
      } else if (target === 'approval') {
        await configManager.setConfig('tool_permissions.approval', next.approval);
        setSnapshot(prev => ({
          ...prev,
          config: { ...prev.config, approval: next.approval },
        }));
        globalEventBus.emit('permission:config:updated', next);
      } else {
        await permissionConfigService.saveConfig(next);
        setSnapshot(readPermissionSnapshot(next));
      }
      return true;
    } catch {
      notificationService.error(copy.saveFailed);
      return false;
    } finally {
      savingRef.current = false;
    }
  }, [copy.saveFailed]);

  const modeApply = useSettingsApply<string>({
    value: snapshot.mode === 'unset' || snapshot.mode === 'unrecognized' ? '' : snapshot.mode,
    onCommit: async next => {
      if (next !== 'ask' && next !== 'auto' && next !== 'full_access') return;
      const ok = await saveConfig(buildModeUpdate(snapshot.config, next as ToolPermissionMode));
      if (!ok) throw new Error(copy.saveFailed);
    },
  });

  const handleModeChange = async (next: string) => {
    if (next !== 'ask' && next !== 'auto' && next !== 'full_access') return;
    if (next === modeApply.value) return;
    if (next === 'full_access') {
      const confirmed = await confirmDanger(
        t('permissionPolicy.fullAccessWarningTitle'),
        t('permissionPolicy.fullAccessWarningMessage'),
        { confirmText: t('permissionPolicy.fullAccessConfirm'), cancelText: t('permissionPolicy.cancel') },
      );
      if (!confirmed) return;
    }
    await modeApply.apply(next);
  };

  const showApply = useSettingsApply<boolean>({
    value: showControl,
    onCommit: async next => {
      await configManager.setConfig(SHOW_PERMISSION_CONTROL_PATH, next);
      setShowControl(next);
    },
  });

  const hooksApply = useSettingsApply<boolean>({
    value: Boolean(hooksCfg?.project_hooks_enabled),
    onCommit: async next => {
      if (hooksLoadFailed) throw new Error(copy.hooksReadFailed);
      const latest = await configManager.getOptionalConfig<Record<string, unknown>>(HOOKS_CONFIG_PATH);
      if (latest !== null && latest !== undefined && typeof latest !== 'object') {
        setHooksLoadFailed(true);
        throw new Error(copy.hooksReadFailed);
      }
      const updated: HooksSafetyShape = {
        ...(latest ?? hooksCfg ?? {}),
        enabled: typeof (latest?.enabled ?? hooksCfg?.enabled) === 'boolean'
          ? Boolean(latest?.enabled ?? hooksCfg?.enabled)
          : true,
        project_hooks_enabled: next,
      };
      await configManager.setConfig(HOOKS_CONFIG_PATH, updated);
      setHooksCfg(updated);
      setHooksLoadFailed(false);
    },
  });

  const handleHooksChange = async (next: boolean) => {
    if (hooksLoadFailed) return;
    if (next) {
      const confirmed = await confirmDanger(copy.projectHooksConfirmTitle, copy.projectHooksConfirmMsg, { confirmText: copy.enable });
      if (!confirmed) return;
    }
    await hooksApply.apply(next);
  };

  const openDecisionSubPage = () => {
    useSettingsStore.getState().openDestination(
      { pageId: 'ai.permissions' },
      getInteractionMotion(),
      { subPage: DECISION_SUBPAGE, rowId: 'permissions.approval' },
    );
  };

  if (route.subPage === DECISION_SUBPAGE) {
    return (
      <SettingsSubPage parent={navLabels.permissions} onBack={() => openHome('permissions', 'permissions.approval')}>
        <div className="sv-sheet" data-openbitfun-scene="settings" data-openbitfun-part="content">
          <SettingsPageHeader title={copy.decisionTitle} />
          <DecisionModelSubPage
            config={snapshot.config}
            models={models}
            defaultModels={defaults}
            decisionName={decisionName}
            decisionEndpoint={decisionEndpoint}
            onSaveConfig={next => saveConfig(next, 'approval')}
            onDecisionChange={patch => {
              if (patch.name !== undefined) setDecisionName(patch.name);
              if (patch.endpoint !== undefined) setDecisionEndpoint(patch.endpoint);
            }}
          />
        </div>
      </SettingsSubPage>
    );
  }

  const ruleCount = snapshot.config.policy.rules.length;
  const fallback = snapshot.mode === 'unset' || snapshot.mode === 'unrecognized';

  return (
    <div className="sv-sheet" data-settings-v2-page="permissions" data-testid="permissions-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={navLabels.permissions} description={copy.pageHint} />
      {status === 'loading' && <ConfigLoadingState label={t('loading.text')} rows={4} />}
      {status === 'error' && <ConfigRetryState message={t('loading.failed')} retryLabel={t('loading.retry')} onRetry={() => void load()} />}
      {status === 'ready' && (
        <>
          <SettingsRowGroup title={copy.policyGroup}>
            <SettingsRow id="permissions.mode" title={t('permissionPolicy.mode')} feedback={modeApply}
              description={fallback ? copy.fallback : t('permissionPolicy.modeDescription')}>
              <Select
                size="sm"
                aria-label={t('permissionPolicy.mode')}
                value={modeApply.value}
                placeholder={snapshot.mode === 'unrecognized' ? copy.unrecognized : copy.unset}
                disabled={modeApply.pending}
                options={[
                  { value: 'ask', label: t('permissionPolicy.ask') },
                  { value: 'auto', label: t('permissionPolicy.autoApprove') },
                  { value: 'full_access', label: t('permissionPolicy.fullAccess') },
                ]}
                onValueChange={val => void handleModeChange(String(val))}
              />
            </SettingsRow>
            <SettingsRow id="permissions.showInChat" title={t('permissionPolicy.showInChatInput')}
              description={t('permissionPolicy.showInChatInputDescription')} width="switch" feedback={showApply}>
              <Switch aria-label={t('permissionPolicy.showInChatInput')} checked={showApply.value} disabled={showApply.pending}
                onChange={e => void showApply.apply(e.target.checked)} />
            </SettingsRow>
            <SettingsRow id="permissions.projectHooks" title={copy.projectHooks}
              description={hooksLoadFailed ? copy.hooksReadFailed : copy.projectHooksDesc} width="switch" feedback={hooksApply}>
              <Switch aria-label={copy.projectHooks} checked={hooksApply.value}
                disabled={hooksApply.pending || hooksLoadFailed || hooksCfg === null}
                onChange={e => void handleHooksChange(e.target.checked)} />
            </SettingsRow>
          </SettingsRowGroup>

          <SettingsRowGroup title={copy.detailGroup}>
            <SettingsDrillRow id="permissions.approval" title={copy.decisionTitle}
              summary={copy.decisionSummary(snapshot.config.approval?.model_kind ?? 'chat')}
              icon={<Cpu size={16} aria-hidden="true" />} onClick={openDecisionSubPage} />
            <SettingsDrillRow id="permissions.rules" title={copy.rulesTitle}
              summary={copy.rulesSummary} count={ruleCount}
              icon={<ShieldCheck size={16} aria-hidden="true" />} onClick={() => setRulesOpen(true)} />
          </SettingsRowGroup>

          <GlobalPermissionRulesDialog
            isOpen={rulesOpen}
            isSaving={rulesSaving}
            rules={snapshot.config.policy.rules}
            onClose={() => setRulesOpen(false)}
            onSave={async (rules: PermissionRule[]) => {
              setRulesSaving(true);
              try {
                return await saveConfig({ ...snapshot.config, policy: { ...snapshot.config.policy, rules } }, 'rules');
              } finally {
                setRulesSaving(false);
              }
            }}
          />
        </>
      )}
    </div>
  );
}
