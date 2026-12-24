import React, { useCallback } from 'react';
import { useNurseryStore } from '../nurseryStore';
import {
  AssistantSettingsPanel,
  type AssistantSwitchTarget,
} from './AssistantSettingsPanel';

export { AssistantSettingsPanel } from './AssistantSettingsPanel';
export type {
  AssistantSettingsLayout,
  AssistantSettingsPanelProps,
  AssistantSettingsTab,
  AssistantSwitchTarget,
} from './AssistantSettingsPanel';

const AssistantConfigPage: React.FC = () => {
  const { activeWorkspaceId, openGallery, openChief, openAssistant } = useNurseryStore();

  const handleSelectAssistant = useCallback(
    (target: AssistantSwitchTarget) => {
      if (target.kind === 'chief') {
        openChief();
      } else {
        openAssistant(target.workspaceId);
      }
    },
    [openAssistant, openChief],
  );

  return (
    <AssistantSettingsPanel
      layout="page"
      workspaceId={activeWorkspaceId}
      onBack={openGallery}
      onSelectAssistant={handleSelectAssistant}
      componentId="assistant-config-page"
      testId="assistant-settings-page"
    />
  );
};

export default AssistantConfigPage;
