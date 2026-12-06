import { ConfigPageSectionStack } from '@/infrastructure/config/components/common';
import { SettingsPage } from '../shared/SettingsPage';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';
import BtwSettingsSection from './BtwSettingsSection';
import DefaultHarnessSection from './DefaultHarnessSection';
import PromptSuggestionSection from './PromptSuggestionSection';
import SessionTitleSection from './SessionTitleSection';

export default function SessionSettingsPage() {
  const sessionAnchor = useSettingsSectionAnchor('session');
  return (
    <SettingsPage pageId="ai.session">
      <ConfigPageSectionStack id={sessionAnchor}>
        <DefaultHarnessSection />
        <SessionTitleSection />
        <PromptSuggestionSection />
      </ConfigPageSectionStack>
      <BtwSettingsSection />
    </SettingsPage>
  );
}
