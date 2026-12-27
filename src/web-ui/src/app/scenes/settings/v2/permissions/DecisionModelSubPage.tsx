import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Combobox, Input, Select, StatusPill } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { configAPI } from '@/infrastructure/api/service-api/ConfigAPI';
import { useModelSelectPresentation, type ModelSelectOption } from '@/infrastructure/config/components/ModelSelectPresentation';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import type { AIModelConfig, DefaultModelsConfig, ToolPermissionConfig } from '@/infrastructure/config/types';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { useNotification } from '@/shared/notification-system';
import { useBlurCommitDraft } from '../../hooks/useBlurCommitDraft';
import { useSettingsApply } from '../../hooks/useSettingsApply';
import { SettingsRow, SettingsRowGroup } from '../primitives';
import { permissionsCopy } from './copy';
import {
  DEFAULT_APPROVAL_MODEL_ID,
  DEFAULT_DECISION_MODEL_ENDPOINT,
  DEFAULT_DECISION_MODEL_NAME,
} from './permissionState';

interface Props {
  config: ToolPermissionConfig;
  models: AIModelConfig[];
  defaultModels: DefaultModelsConfig;
  decisionName: string;
  decisionEndpoint: string;
  onSaveConfig: (next: ToolPermissionConfig) => Promise<boolean>;
  onDecisionChange: (patch: { name?: string; endpoint?: string }) => void;
}

export function DecisionModelSubPage({
  config,
  models,
  defaultModels,
  decisionName,
  decisionEndpoint,
  onSaveConfig,
  onDecisionChange,
}: Props) {
  const { t, i18n } = useTranslation('settings/runtime');
  const copy = permissionsCopy(i18n?.language);
  const notification = useNotification();
  const { buildModelOption } = useModelSelectPresentation();
  const scope = getActiveSurfaceScope();
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [credStatus, setCredStatus] = useState<boolean | 'checking' | 'error'>('checking');
  const [credRetry, setCredRetry] = useState(0);
  const [credSaving, setCredSaving] = useState(false);
  const credSeq = useRef(0);

  // Credential presence is ALWAYS queried independently, never served from config cache.
  useEffect(() => {
    const seq = ++credSeq.current;
    let active = true;
    setCredStatus('checking');
    void configAPI.getDecisionModelCredentialStatus().then(res => {
      if (!active || seq !== credSeq.current || !scope.isCurrent()) return;
      setCredStatus(typeof res?.configured === 'boolean' ? res.configured : 'error');
    }).catch(() => {
      if (active && seq === credSeq.current && scope.isCurrent()) setCredStatus('error');
    });
    return () => { active = false; credSeq.current += 1; };
  }, [credRetry, scope]);

  const modelKind = config.approval?.model_kind ?? 'chat';
  const approvalModelId = modelKind === 'chat'
    ? (config.approval?.chat_model_id?.trim() || DEFAULT_APPROVAL_MODEL_ID)
    : DEFAULT_APPROVAL_MODEL_ID;

  const selectable = useMemo(
    () => models.filter(item => item.enabled && typeof item.id === 'string' && item.id.trim().length > 0),
    [models],
  );
  const options = useMemo<ModelSelectOption[]>(() => {
    const byId = new Map(selectable.map(item => [item.id, item]));
    const primary = defaultModels.primary ? byId.get(defaultModels.primary) : undefined;
    const fast = (defaultModels.fast ? byId.get(defaultModels.fast) : undefined) ?? primary;
    const role = (id: 'fast' | 'primary', model: AIModelConfig | undefined): ModelSelectOption => ({
      value: id,
      label: t(`permissionPolicy.approvalModel${id === 'fast' ? 'Fast' : 'Primary'}`),
      description: model ? buildModelOption(model).label : t('permissionPolicy.approvalModelNotConfigured'),
      disabled: !model,
    });
    const list = [role('fast', fast), role('primary', primary), ...selectable.map(buildModelOption)];
    if (approvalModelId && !list.some(item => item.value === approvalModelId)) {
      list.unshift({ value: approvalModelId, label: t('permissionPolicy.approvalModelUnavailable', { id: approvalModelId }), disabled: true });
    }
    return list;
  }, [approvalModelId, buildModelOption, defaultModels, selectable, t]);

  const kindState = useSettingsApply<'chat' | 'decision'>({
    value: modelKind === 'decision' ? 'decision' : 'chat',
    onCommit: async next => {
      const ok = await onSaveConfig({
        ...config,
        approval: {
          ...(config.approval ?? {
            strategy: 'interactive' as const,
            model_kind: 'chat' as const,
            chat_model_id: approvalModelId,
            timeout_ms: 30_000,
            on_ask: 'user' as const,
            on_error: 'ask' as const,
          }),
          model_kind: next,
        },
      });
      if (!ok) throw new Error(copy.saveFailed);
    },
  });

  const modelState = useSettingsApply<string>({
    value: approvalModelId,
    onCommit: async next => {
      const ok = await onSaveConfig({
        ...config,
        approval: {
          ...(config.approval ?? {
            strategy: 'interactive' as const,
            model_kind: 'chat' as const,
            chat_model_id: '',
            timeout_ms: 30_000,
            on_ask: 'user' as const,
            on_error: 'ask' as const,
          }),
          model_kind: 'chat',
          chat_model_id: next,
        },
      });
      if (!ok) throw new Error(copy.saveFailed);
    },
  });

  const nameDraft = useBlurCommitDraft({
    value: decisionName || DEFAULT_DECISION_MODEL_NAME,
    validate: text => (text.trim() ? null : copy.saveFailed),
    onCommit: async text => {
      const next = text.trim();
      await configManager.setConfig('ai.decision_model.model_name', next);
      onDecisionChange({ name: next });
    },
  });

  const endpointDraft = useBlurCommitDraft({
    value: decisionEndpoint || DEFAULT_DECISION_MODEL_ENDPOINT,
    validate: text => (/^https?:\/\/\S+$/i.test(text.trim()) ? null : copy.saveFailed),
    onCommit: async text => {
      const next = text.trim();
      await configManager.setConfig('ai.decision_model.endpoint', next);
      onDecisionChange({ endpoint: next });
    },
  });

  const saveKey = async () => {
    if (typeof credStatus !== 'boolean' || !apiKeyDraft.trim() || credSaving) return;
    const seq = ++credSeq.current;
    setCredSaving(true);
    try {
      const res = await configAPI.saveDecisionModelCredential(apiKeyDraft.trim());
      if (!scope.isCurrent() || seq !== credSeq.current) return;
      if (res?.configured !== true) { setCredStatus('error'); throw new Error('unconfirmed'); }
      setApiKeyDraft('');
      setCredStatus(true);
      notification.success(copy.saved);
    } catch {
      if (scope.isCurrent() && seq === credSeq.current) {
        setCredStatus('error');
        notification.error(copy.saveFailed);
      }
    } finally {
      if (scope.isCurrent()) setCredSaving(false);
    }
  };

  const clearKey = async () => {
    if (credStatus !== true || credSaving) return;
    const seq = ++credSeq.current;
    setCredSaving(true);
    try {
      const res = await configAPI.clearDecisionModelCredential();
      if (!scope.isCurrent() || seq !== credSeq.current) return;
      if (res?.configured !== false) { setCredStatus('error'); throw new Error('unconfirmed'); }
      setCredStatus(false);
      setApiKeyDraft('');
      notification.success(copy.saved);
    } catch {
      if (scope.isCurrent() && seq === credSeq.current) {
        setCredStatus('error');
        notification.error(copy.saveFailed);
      }
    } finally {
      if (scope.isCurrent()) setCredSaving(false);
    }
  };

  return (
    <div data-settings-v2-subpage="decision-model">
      <SettingsRowGroup title={copy.decisionTitle} note={kindState.value === 'decision' ? copy.credentialWarn : undefined}>
        <SettingsRow id="permissions.approval" title={t('permissionPolicy.approvalModelKind')} feedback={kindState}>
          <Select
            size="sm"
            aria-label={t('permissionPolicy.approvalModelKind')}
            value={kindState.value}
            disabled={kindState.pending}
            options={[
              { value: 'chat', label: t('permissionPolicy.chatModel') },
              { value: 'decision', label: t('permissionPolicy.decisionModel') },
            ]}
            onValueChange={val => void kindState.apply(String(val) === 'decision' ? 'decision' : 'chat')}
          />
        </SettingsRow>
        {kindState.value !== 'decision' ? (
          <SettingsRow id="permissions.approvalModel" title={t('permissionPolicy.approvalModel')} width="input" feedback={modelState}>
            <Combobox
              size="sm"
              aria-label={t('permissionPolicy.approvalModel')}
              value={modelState.value}
              options={options}
              disabled={modelState.pending || options.length === 0}
              onValueChange={val => void modelState.apply(String(Array.isArray(val) ? (val[0] ?? '') : val))}
            />
          </SettingsRow>
        ) : (
          <>
            <SettingsRow id="permissions.decisionName" title={t('permissionPolicy.decisionModelName')} description={copy.endpointHint} width="input"
              feedback={{ saved: nameDraft.saved, pending: nameDraft.pending, error: nameDraft.error, retry: nameDraft.retry }}>
              <Input {...nameDraft.inputProps} size="sm" aria-label={t('permissionPolicy.decisionModelName')} />
            </SettingsRow>
            <SettingsRow id="permissions.decisionEndpoint" title={t('permissionPolicy.decisionModelEndpoint')} description={copy.endpointHint} width="input"
              feedback={{ saved: endpointDraft.saved, pending: endpointDraft.pending, error: endpointDraft.error, retry: endpointDraft.retry }}>
              <Input {...endpointDraft.inputProps} size="sm" aria-label={t('permissionPolicy.decisionModelEndpoint')} />
            </SettingsRow>
            <SettingsRow id="permissions.decisionKey" title={t('permissionPolicy.decisionModelApiKey')} width="block"
              description={credStatus === 'checking' ? copy.keyChecking : credStatus === 'error' ? copy.keyError : copy.credentialWarn}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <StatusPill tone={credStatus === true ? 'success' : credStatus === 'error' ? 'danger' : 'neutral'}>
                  {credStatus === true ? copy.keyConfigured : credStatus === false ? copy.keyMissing : credStatus === 'error' ? copy.keyError : copy.keyChecking}
                </StatusPill>
                {credStatus === 'error' && (
                  <Button size="sm" variant="outline" onClick={() => setCredRetry(n => n + 1)}>{copy.retry}</Button>
                )}
                <Input size="sm" type="password" autoComplete="new-password" value={apiKeyDraft}
                  placeholder={copy.keyPlaceholder} disabled={credSaving || typeof credStatus !== 'boolean'}
                  onChange={e => setApiKeyDraft(e.target.value)} style={{ flex: '1 1 180px' }} />
                <Button size="sm" variant="primary" disabled={credSaving || typeof credStatus !== 'boolean' || !apiKeyDraft.trim()}
                  loading={credSaving} onClick={() => void saveKey()}>
                  {copy.saveKey}
                </Button>
                {credStatus === true && (
                  <Button size="sm" variant="outline" tone="danger" disabled={credSaving} onClick={() => void clearKey()}>
                    {copy.clearKey}
                  </Button>
                )}
              </div>
            </SettingsRow>
          </>
        )}
      </SettingsRowGroup>
    </div>
  );
}
