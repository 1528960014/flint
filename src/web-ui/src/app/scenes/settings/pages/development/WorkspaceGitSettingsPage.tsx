import { SettingsPage } from '../shared/SettingsPage';
import { EditorSettingsSection } from './EditorSettingsPage';
import GitCommitSettingsSection from './GitCommitSettingsSection';
import { TerminalSection } from './TerminalSettingsPage';
import WorkspaceGeneralSection from './WorkspaceGeneralSection';
import WorkspaceSearchSection from './WorkspaceSearchSection';
import WorktreeSettingsSection from './WorktreeSettingsSection';

export default function WorkspaceGitSettingsPage() {
  return (
    <SettingsPage pageId="development.workspace">
      <EditorSettingsSection />
      <TerminalSection />
      <WorkspaceSearchSection />
      <GitCommitSettingsSection />
      <WorktreeSettingsSection />
      <WorkspaceGeneralSection />
    </SettingsPage>
  );
}
