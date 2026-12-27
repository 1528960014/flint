import { useEffect, useState } from 'react';
import { Button } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { useCurrentWorkspace } from '@/infrastructure/contexts/WorkspaceContext';
import type { SettingsPageProps, SettingsSectionId } from '../../settingsTypes';
import { SettingsPageHeader, SettingsRowGroup } from '../primitives';
import { workspaceCopy } from './copy';
import { WorkspaceSettingsDialog, type WorkspaceSettingsTab } from './WorkspaceSettingsDialog';

function tabForSection(sectionId?: SettingsSectionId): WorkspaceSettingsTab {
  if (sectionId === 'git' || sectionId === 'worktrees') return 'git';
  return 'general';
}

/**
 * Legacy `development.workspace` route entry:
 * maps `sectionId` (`git`/`worktrees`/`workspace-search`) to the matching tab and
 * re-activates it whenever a fresh navigation request arrives.
 */
export default function WorkspaceSettingsEntry({ sectionId, navigationRequestId }: SettingsPageProps) {
  const { i18n } = useTranslation('settings');
  const copy = workspaceCopy(i18n?.language);
  const { workspace } = useCurrentWorkspace();
  const workspaceKey = workspace?.id ?? workspace?.rootPath ?? '';
  const hasWorkspace = Boolean(workspaceKey);
  const [open, setOpen] = useState(hasWorkspace);
  const [targetTab, setTargetTab] = useState<WorkspaceSettingsTab>(() => tabForSection(sectionId));

  useEffect(() => {
    setTargetTab(tabForSection(sectionId));
    setOpen(hasWorkspace);
  }, [hasWorkspace, navigationRequestId, sectionId, workspaceKey]);

  return (
    <div className="sv-sheet" data-settings-v2-page="workspace" data-testid="workspace-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={copy.title} description={workspace ? workspace.name : copy.noWorkspaceDesc} />
      <SettingsRowGroup title={workspace ? workspace.name : copy.noWorkspaceTitle}>
        <div data-openbitfun-scene="settings" data-openbitfun-part="row" style={{ padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <span>{workspace ? copy.title : copy.noWorkspaceDesc}</span>
          {workspace && (
            <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
              {copy.openDialog}
            </Button>
          )}
        </div>
      </SettingsRowGroup>
      <WorkspaceSettingsDialog
        open={open && Boolean(workspace)}
        initialTab={targetTab}
        navigationRequestId={navigationRequestId}
        onClose={() => setOpen(false)}
      />
    </div>
  );
}
