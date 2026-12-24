import React, { useCallback } from 'react';
import { useNurseryStore } from '../nurseryStore';
import {
  AssistantSettingsPanel,
  type AssistantSwitchTarget,
} from './AssistantSettingsPanel';

const ChiefConfigPage: React.FC = () => {
  const { openGallery, openChief, openAssistant } = useNurseryStore();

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
      forceChief
      onBack={openGallery}
      onSelectAssistant={handleSelectAssistant}
      componentId="chief-config-page"
      testId="chief-config-page"
    />
  );
};

export default ChiefConfigPage;
