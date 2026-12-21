/**
 * CollabMountAgentPanel — Phase 2 upgrade of the inspector mount form.
 *
 * Adds a local project-repo (workspaceId) picker, standard/ACP engine choice
 * backed by the read-only ACP client registry, the L2 SandboxWrite tier with
 * an isolation-worktree explanation, the self-owned trusted toggle, project
 * memory read access, and node capability tags. The panel is fully controlled:
 * the workspace keeps the per-room form state and submits through `onSubmit`.
 */

import React, { useMemo } from 'react';
import { Button, Input, Select, type SelectOption } from '@openbitfun/ui';
import type { RoomAccessTier } from './types';
import type { CollabBadgeTranslate } from './CollabAgentBadges';

export interface LocalAssistantChoice {
  assistantId: string;
  displayName: string;
}

export interface LocalWorkspaceChoice {
  workspaceId: string;
  displayName: string;
}

export interface AcpClientChoice {
  clientId: string;
  displayName: string;
  status: string;
}

export interface MountFormStateV2 {
  source: 'picker' | 'manual';
  assistantId: string;
  displayName: string;
  tier: RoomAccessTier;
  offlineTier: RoomAccessTier;
  workspaceId: string;
  engineType: 'standard' | 'acp';
  acpClientId: string;
  capabilitiesInput: string;
  selfOwnedTrusted: boolean;
  allowProjectMemoryRead: boolean;
}

export interface CollabMountAgentPanelProps {
  form: MountFormStateV2;
  onPatch: (patch: Partial<MountFormStateV2>) => void;
  localAssistants: LocalAssistantChoice[];
  localWorkspaces: LocalWorkspaceChoice[];
  acpClients: AcpClientChoice[];
  tierOptions: SelectOption[];
  manualSentinel: string;
  submitting: boolean;
  canSubmit: boolean;
  t: CollabBadgeTranslate;
  onAssistantPickerChange: (value: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  onCancel: () => void;
}

export const CollabMountAgentPanel: React.FC<CollabMountAgentPanelProps> = ({
  form,
  onPatch,
  localAssistants,
  localWorkspaces,
  acpClients,
  tierOptions,
  manualSentinel,
  submitting,
  canSubmit,
  t,
  onAssistantPickerChange,
  onSubmit,
  onCancel,
}) => {
  const isAcp = form.engineType === 'acp';
  const showSandboxHint = form.tier === 'sandbox_write';
  const isPrivileged = form.tier === 'privileged_with_approval';

  const acpOptions = useMemo<SelectOption[]>(
    () =>
      acpClients.map(client => ({
        value: client.clientId,
        label: `${client.displayName} (${client.status})`,
      })),
    [acpClients],
  );

  const workspaceOptions = useMemo<SelectOption[]>(
    () => [
      { value: '__none__', label: t('collabRoom.mount.workspaceNone') },
      ...localWorkspaces.map(ws => ({ value: ws.workspaceId, label: ws.displayName })),
    ],
    [localWorkspaces, t],
  );

  return (
    <form className="collab-room__mount-form" onSubmit={onSubmit}>
      {localAssistants.length > 0 && (
        <div className="collab-room__field">
          <label className="collab-room__field-label">
            {t('collabRoom.forms.assistantPickerLabel')}
          </label>
          <Select
            size="sm"
            width="full"
            aria-label={t('collabRoom.forms.assistantPickerLabel')}
            value={form.source === 'manual' ? manualSentinel : form.assistantId}
            placeholder={t('collabRoom.forms.assistantPickerPlaceholder')}
            options={[
              ...localAssistants.map(a => ({ value: a.assistantId, label: a.displayName })),
              { value: manualSentinel, label: t('collabRoom.forms.assistantPickerManual') },
            ]}
            onValueChange={value => onAssistantPickerChange(String(value))}
          />
        </div>
      )}
      {(form.source === 'manual' || localAssistants.length === 0) && (
        <div className="collab-room__field">
          <label className="collab-room__field-label">
            {t('collabRoom.forms.assistantIdLabel')}
          </label>
          <Input
            value={form.assistantId}
            onChange={e => onPatch({ assistantId: e.target.value, source: 'manual' })}
            placeholder={t('collabRoom.forms.assistantIdPlaceholder')}
            aria-label={t('collabRoom.forms.assistantIdLabel')}
          />
        </div>
      )}

      <div className="collab-room__field">
        <label className="collab-room__field-label">
          {t('collabRoom.forms.agentNameLabel')}
        </label>
        <Input
          value={form.displayName}
          onChange={e => onPatch({ displayName: e.target.value })}
          placeholder={t('collabRoom.forms.agentNamePlaceholder')}
          aria-label={t('collabRoom.forms.agentNameLabel')}
        />
      </div>

      <div className="collab-room__field">
        <label className="collab-room__field-label">{t('collabRoom.mount.engineLabel')}</label>
        <Select
          size="sm"
          value={form.engineType}
          options={[
            { value: 'standard', label: t('collabRoom.mount.engineStandard') },
            { value: 'acp', label: t('collabRoom.mount.engineAcp') },
          ]}
          aria-label={t('collabRoom.mount.engineLabel')}
          data-testid="collab-mount-engine-select"
          onValueChange={value => {
            const next = String(value);
            onPatch({
              engineType: next === 'acp' ? 'acp' : 'standard',
              acpClientId: next === 'acp' ? form.acpClientId : '',
            });
          }}
        />
      </div>

      {isAcp && (
        <div className="collab-room__field" data-testid="collab-mount-acp-field">
          <label className="collab-room__field-label">{t('collabRoom.mount.acpClientLabel')}</label>
          {acpOptions.length > 0 ? (
            <Select
              size="sm"
              width="full"
              value={form.acpClientId || undefined}
              placeholder={t('collabRoom.mount.acpClientPlaceholder')}
              options={acpOptions}
              aria-label={t('collabRoom.mount.acpClientLabel')}
              onValueChange={value => onPatch({ acpClientId: String(value) })}
            />
          ) : (
            <>
              <Input
                value={form.acpClientId}
                onChange={e => onPatch({ acpClientId: e.target.value })}
                placeholder={t('collabRoom.mount.acpClientIdPlaceholder')}
                aria-label={t('collabRoom.mount.acpClientLabel')}
              />
              <p className="collab-room__field-hint">{t('collabRoom.mount.acpNoClientsHint')}</p>
            </>
          )}
        </div>
      )}

      <div className="collab-room__field">
        <label className="collab-room__field-label">{t('collabRoom.mount.workspaceLabel')}</label>
        <Select
          size="sm"
          width="full"
          value={form.workspaceId || '__none__'}
          options={workspaceOptions}
          aria-label={t('collabRoom.mount.workspaceLabel')}
          data-testid="collab-mount-workspace-select"
          onValueChange={value => {
            const next = String(value);
            onPatch({ workspaceId: next === '__none__' ? '' : next });
          }}
        />
        {showSandboxHint && !form.workspaceId && (
          <p className="collab-room__field-hint" data-testid="collab-mount-sandbox-hint">
            {t('collabRoom.mount.sandboxNeedsWorkspace')}
          </p>
        )}
      </div>

      <div className="collab-room__field-row">
        <div className="collab-room__field">
          <label className="collab-room__field-label">
            {t('collabRoom.forms.agentTierLabel')}
          </label>
          <Select
            size="sm"
            value={form.tier}
            options={tierOptions}
            aria-label={t('collabRoom.forms.agentTierLabel')}
            onValueChange={value => onPatch({ tier: String(value) as RoomAccessTier })}
          />
        </div>
        <div className="collab-room__field">
          <label className="collab-room__field-label">
            {t('collabRoom.forms.agentOfflineTierLabel')}
          </label>
          <Select
            size="sm"
            value={form.offlineTier}
            options={tierOptions}
            aria-label={t('collabRoom.forms.agentOfflineTierLabel')}
            onValueChange={value => onPatch({ offlineTier: String(value) as RoomAccessTier })}
          />
        </div>
      </div>

      {showSandboxHint && (
        <p className="collab-room__field-hint collab-room__field-hint--sandbox" data-testid="collab-mount-sandbox-note">
          {isAcp ? t('collabRoom.mount.sandboxNoteAcp') : t('collabRoom.mount.sandboxNote')}
        </p>
      )}
      {isPrivileged && (
        <p className="collab-room__field-hint collab-room__field-hint--privileged">
          {t('collabRoom.mount.privilegedNote')}
        </p>
      )}

      <label className="collab-room__toggle-row" data-testid="collab-mount-memory-toggle">
        <input
          type="checkbox"
          checked={form.allowProjectMemoryRead}
          onChange={e => onPatch({ allowProjectMemoryRead: e.target.checked })}
        />
        <span>{t('collabRoom.mount.memoryRead')}</span>
      </label>

      <label className="collab-room__toggle-row" data-testid="collab-mount-trusted-toggle">
        <input
          type="checkbox"
          checked={form.selfOwnedTrusted}
          onChange={e => onPatch({ selfOwnedTrusted: e.target.checked })}
        />
        <span>{t('collabRoom.mount.selfOwnedTrusted')}</span>
      </label>
      {form.selfOwnedTrusted && (
        <p className="collab-room__field-hint collab-room__field-hint--warning">
          {t('collabRoom.mount.trustedWarning')}
        </p>
      )}

      <div className="collab-room__field">
        <label className="collab-room__field-label">{t('collabRoom.mount.capabilitiesLabel')}</label>
        <Input
          value={form.capabilitiesInput}
          onChange={e => onPatch({ capabilitiesInput: e.target.value })}
          placeholder={t('collabRoom.mount.capabilitiesPlaceholder')}
          aria-label={t('collabRoom.mount.capabilitiesLabel')}
        />
        <p className="collab-room__field-hint">{t('collabRoom.mount.capabilitiesHint')}</p>
      </div>

      <div className="collab-room__form-footer">
        <Button
          type="button"
          size="sm"
          variant="quiet"
          disabled={submitting}
          onClick={onCancel}
        >
          {t('collabRoom.actions.cancel')}
        </Button>
        <Button type="submit" size="sm" variant="primary" disabled={!canSubmit || submitting}>
          {t('collabRoom.actions.mountAgent')}
        </Button>
      </div>
    </form>
  );
};

export default CollabMountAgentPanel;
