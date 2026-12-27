import { useCallback, useEffect, useState } from 'react';
import { Button, ConfirmDialog, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle, StatusPill } from '@openbitfun/ui';
import { FolderGit2, Plug, Settings2, ShieldAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSceneStore } from '@/app/stores/sceneStore';
import {
  cancelPendingSettingsNavigation,
  discardAndContinueSettingsNavigation,
  getSettingsDraftSnapshot,
  requestSettingsDraftExit,
  saveAndContinueSettingsNavigation,
  useSettingsDraftSnapshot,
} from '@/infrastructure/config/settingsDraftRegistry';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { useCurrentWorkspace } from '@/infrastructure/contexts/WorkspaceContext';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import GitCommitSettingsSection from '../../pages/development/GitCommitSettingsSection';
import WorkspaceGeneralSection from '../../pages/development/WorkspaceGeneralSection';
import WorkspaceSearchSection from '../../pages/development/WorkspaceSearchSection';
import WorktreeSettingsSection from '../../pages/development/WorktreeSettingsSection';
import { useSettingsStore } from '../../settingsStore';
import { SettingsRow, SettingsRowGroup } from '../primitives';
import { workspaceCopy } from './copy';

export type WorkspaceSettingsTab = 'general' | 'git' | 'mcp' | 'hooks';

interface Props {
  open: boolean;
  onClose: () => void;
  initialTab?: WorkspaceSettingsTab;
  navigationRequestId?: number;
}

/**
 * Standalone Workspace Settings dialog (4 tabs: General, Git & Worktree, Project MCP, Project Hooks).
 * Guards local drafts (e.g. Worktree) across tab switches, close, Escape and cross-scene navigation.
 * Project hooks remain read-only here because `app.hooks.project_hooks_enabled` is a global flag.
 */
export function WorkspaceSettingsDialog({ open, onClose, initialTab = 'general', navigationRequestId }: Props) {
  const { t, i18n } = useTranslation('settings');
  const copy = workspaceCopy(i18n?.language);
  const { workspace } = useCurrentWorkspace();
  const { pendingNavigation } = useSettingsDraftSnapshot();
  const [tab, setTab] = useState<WorkspaceSettingsTab>(initialTab);
  const [hooksState, setHooksState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [globalProjectHooks, setGlobalProjectHooks] = useState<boolean | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setHooksState('loading');
    let active = true;
    void configManager.getOptionalConfig<Record<string, unknown>>('app.hooks').then(cfg => {
      if (!active) return;
      if (cfg === null || cfg === undefined || typeof cfg === 'object') {
        setGlobalProjectHooks(Boolean(cfg?.project_hooks_enabled));
        setHooksState('ready');
      } else {
        setGlobalProjectHooks(null);
        setHooksState('error');
      }
    }).catch(() => {
      if (!active) return;
      setGlobalProjectHooks(null);
      setHooksState('error');
    });
    return () => { active = false; };
  }, [initialTab, navigationRequestId, open]);

  const guardWorkspaceDrafts = useCallback((commit: () => void) => {
    const ids = getSettingsDraftSnapshot().resources
      .filter(r => r.pageId === 'development.workspace')
      .map(r => r.id);
    requestSettingsDraftExit(ids, commit, { owner: 'workspace-dialog' });
  }, []);

  const handleClose = useCallback(() => {
    guardWorkspaceDrafts(onClose);
  }, [guardWorkspaceDrafts, onClose]);

  const handleTabChange = useCallback((next: WorkspaceSettingsTab) => {
    if (next === tab) return;
    guardWorkspaceDrafts(() => setTab(next));
  }, [guardWorkspaceDrafts, tab]);

  const navigateGlobal = useCallback((pageId: 'tools.mcp' | 'ai.permissions') => {
    guardWorkspaceDrafts(() => {
      onClose();
      useSceneStore.getState().openScene('settings');
      useSettingsStore.getState().openDestination({ pageId }, getInteractionMotion());
    });
  }, [guardWorkspaceDrafts, onClose]);

  if (!open) return null;

  const tabs: readonly { id: WorkspaceSettingsTab; label: string; icon: React.ReactNode }[] = [
    { id: 'general', label: copy.tabGeneral, icon: <Settings2 size={14} aria-hidden="true" /> },
    { id: 'git', label: copy.tabGit, icon: <FolderGit2 size={14} aria-hidden="true" /> },
    { id: 'mcp', label: copy.tabMcp, icon: <Plug size={14} aria-hidden="true" /> },
    { id: 'hooks', label: copy.tabHooks, icon: <ShieldAlert size={14} aria-hidden="true" /> },
  ];

  const hooksPillTone = hooksState === 'error'
    ? 'danger'
    : hooksState === 'ready' && globalProjectHooks
      ? 'warning'
      : 'neutral';
  const hooksPillLabel = hooksState === 'loading'
    ? copy.hooksStatusLoading
    : hooksState === 'error'
      ? copy.hooksStatusUnavailable
      : globalProjectHooks
        ? copy.hooksStatusEnabled
        : copy.hooksStatusDisabled;

  return (
    <Dialog open={open} onOpenChange={v => { if (!v) handleClose(); }}>
      <DialogHeader>
        <DialogTitle>{copy.title}{workspace?.name ? ` · ${workspace.name}` : ''}</DialogTitle>
        <DialogClose />
      </DialogHeader>
      <DialogBody>
        <div className="sv-token-scope">
          <div role="tablist" data-openbitfun-scene="settings" data-openbitfun-part="header"
            style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 14 }}>
            {tabs.map(item => (
              <Button key={item.id} size="sm" variant={tab === item.id ? 'primary' : 'outline'}
                leadingIcon={item.icon} role="tab" aria-selected={tab === item.id}
                onClick={() => handleTabChange(item.id)}>
                {item.label}
              </Button>
            ))}
          </div>

          <div data-openbitfun-scene="settings" data-openbitfun-part="content">
            {tab === 'general' && (
              <div className="sv-embedded">
                <WorkspaceGeneralSection />
                <WorkspaceSearchSection />
              </div>
            )}
            {tab === 'git' && (
              <div className="sv-embedded">
                <GitCommitSettingsSection />
                <WorktreeSettingsSection />
              </div>
            )}
            {tab === 'mcp' && (
              <SettingsRowGroup title={copy.tabMcp}>
                <SettingsRow id="workspace.mcp.path" title={copy.mcpWorkspacePath}
                  description={workspace?.rootPath || copy.mcpNoPath} width="block">
                  <span className="sv-desc">{copy.mcpHint}</span>
                </SettingsRow>
                <SettingsRow id="workspace.mcp" title={copy.mcpInheritTitle} description={copy.mcpInheritDesc}>
                  <Button size="sm" variant="outline" onClick={() => navigateGlobal('tools.mcp')}>
                    {copy.openGlobalMcp}
                  </Button>
                </SettingsRow>
              </SettingsRowGroup>
            )}
            {tab === 'hooks' && (
              <SettingsRowGroup title={copy.tabHooks}>
                <SettingsRow id="permissions.projectHooks" title={copy.projectHooks}
                  description={copy.projectHooksDesc} width="choice">
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                    <StatusPill tone={hooksPillTone}>{hooksPillLabel}</StatusPill>
                    <Button size="sm" variant="outline" onClick={() => navigateGlobal('ai.permissions')}>
                      {copy.openGlobalPermissions}
                    </Button>
                  </div>
                </SettingsRow>
              </SettingsRowGroup>
            )}
          </div>
        </div>

        <ConfirmDialog
          open={pendingNavigation?.owner === 'workspace-dialog'}
          testId="workspace-settings-unsaved-dialog"
          title={t('changeGuard.title')}
          message={pendingNavigation?.failed
            ? t('changeGuard.saveFailed')
            : t('changeGuard.message', { count: pendingNavigation?.resourceLabels.length ?? 0 })}
          preview={pendingNavigation?.resourceLabels.length ? (
            <ul className="openbitfun-settings-scene__draft-list">
              {pendingNavigation.resourceLabels.map((label, index) => (
                <li key={`${label}:${index}`}>{label}</li>
              ))}
            </ul>
          ) : undefined}
          cancelText={t('changeGuard.keepEditing')}
          secondaryText={t('changeGuard.discardAndLeave')}
          confirmText={t('changeGuard.saveAndLeave')}
          pendingAction={pendingNavigation?.action === 'save'
            ? 'confirm'
            : pendingNavigation?.action === 'discard'
              ? 'secondary'
              : null}
          onOpenChange={() => cancelPendingSettingsNavigation()}
          onSecondary={async () => { await discardAndContinueSettingsNavigation(); }}
          onConfirm={async () => { await saveAndContinueSettingsNavigation(); }}
          closeOnPointerOutside={false}
          type={pendingNavigation?.failed ? 'error' : 'warning'}
        />
      </DialogBody>
      <DialogFooter>
        <Button size="sm" variant="outline" onClick={handleClose}>{copy.close}</Button>
      </DialogFooter>
    </Dialog>
  );
}
