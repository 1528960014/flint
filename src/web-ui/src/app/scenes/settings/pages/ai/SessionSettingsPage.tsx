import { ConfigPageSectionStack } from '@/infrastructure/config/components/common';
import { SettingsPage } from '../shared/SettingsPage';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';
import CompactionSection from './CompactionSection';
import BtwSettingsSection from './BtwSettingsSection';
import DefaultHarnessSection from './DefaultHarnessSection';
import { MediaVoiceSection } from './MediaVoiceSettingsPage';
import PromptSuggestionSection from './PromptSuggestionSection';
import SessionTitleSection from './SessionTitleSection';

export default function SessionSettingsPage() {
  const sessionAnchor = useSettingsSectionAnchor('session');
  return (
    <SettingsPage pageId="ai.session">
      <ConfigPageSectionStack id={sessionAnchor}>
        <DefaultHarnessSection />
        <SessionTitleSection />
        <CompactionSection />
        <PromptSuggestionSection />
      </ConfigPageSectionStack>
      <BtwSettingsSection />
      <MediaVoiceSection />
    </SettingsPage>
  );
}
