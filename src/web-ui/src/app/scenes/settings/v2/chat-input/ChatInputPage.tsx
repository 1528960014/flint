import { Keyboard, SlidersHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { labels } from '../../catalog/labels';
import BtwSettingsSection from '../../pages/ai/BtwSettingsSection';
import CompactionSection from '../../pages/ai/CompactionSection';
import DefaultHarnessSection from '../../pages/ai/DefaultHarnessSection';
import PromptSuggestionSection from '../../pages/ai/PromptSuggestionSection';
import SessionTitleSection from '../../pages/ai/SessionTitleSection';
import KeyboardShortcutsSection from '../../pages/application/KeyboardShortcutsSection';
import MessageSendingSettingsSection from '../../pages/application/MessageSendingSettingsSection';
import TextSelectionSettingsSection from '../../pages/application/TextSelectionSettingsSection';
import { settingsCopy } from '../../pages/shared/settingsCopy';
import { useSettingsStore } from '../../settingsStore';
import type { SettingsPageProps } from '../../settingsTypes';
import { openHome, useRoute } from '../navigation';
import { SettingsDrillRow, SettingsPageHeader, SettingsRowGroup, SettingsSubPage } from '../primitives';

/** Chat & Input v2: primary essentials + drill-ins for advanced session behavior and shortcuts. */
export default function ChatInputPage({ sectionId }: SettingsPageProps) {
  const { i18n } = useTranslation('settings');
  const navLabels = labels(i18n?.language);
  const route = useRoute();
  const s = (en: string, cn: string, tw: string) => settingsCopy(i18n?.language, en, cn, tw);
  const shortcutsLabel = s('Keyboard shortcuts', '快捷键', '快速鍵');
  const advancedLabel = s('Compaction, suggestions & Btw', '上下文压缩、提示建议与 Btw 侧问', '上下文壓縮、提示建議與 Btw 側問');

  if (route.subPage === 'shortcuts' || sectionId === 'shortcuts') {
    return (
      <SettingsSubPage parent={navLabels['chat-input']} onBack={() => openHome('chat-input', 'shortcuts')}>
        <div className="sv-sheet" data-settings-v2-subpage="shortcuts" data-openbitfun-scene="settings" data-openbitfun-part="content">
          <SettingsPageHeader title={shortcutsLabel} />
          <div className="sv-embedded">
            <KeyboardShortcutsSection hideTitle />
          </div>
        </div>
      </SettingsSubPage>
    );
  }

  if (route.subPage === 'session-advanced') {
    return (
      <SettingsSubPage parent={navLabels['chat-input']} onBack={() => openHome('chat-input', 'session.advanced')}>
        <div className="sv-sheet" data-settings-v2-subpage="session-advanced" data-openbitfun-scene="settings" data-openbitfun-part="content">
          <SettingsPageHeader title={advancedLabel} />
          <div className="sv-embedded">
            <CompactionSection />
            <PromptSuggestionSection />
            <BtwSettingsSection />
          </div>
        </div>
      </SettingsSubPage>
    );
  }

  return (
    <div className="sv-sheet" data-settings-v2-page="chat-input" data-testid="chat-input-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={navLabels['chat-input']} />
      <div className="sv-embedded">
        <DefaultHarnessSection />
        <SessionTitleSection />
        <MessageSendingSettingsSection />
        <TextSelectionSettingsSection />
      </div>
      <SettingsRowGroup>
        <SettingsDrillRow
          id="session.advanced"
          title={advancedLabel}
          icon={<SlidersHorizontal size={16} aria-hidden="true" />}
          onClick={() => useSettingsStore.getState().openDestination(
            { pageId: 'application.input' },
            getInteractionMotion(),
            { subPage: 'session-advanced', rowId: 'session.advanced' },
          )}
        />
        <SettingsDrillRow
          id="shortcuts"
          title={shortcutsLabel}
          icon={<Keyboard size={16} aria-hidden="true" />}
          onClick={() => useSettingsStore.getState().openDestination(
            { pageId: 'application.input', sectionId: 'shortcuts' },
            getInteractionMotion(),
          )}
        />
      </SettingsRowGroup>
    </div>
  );
}
