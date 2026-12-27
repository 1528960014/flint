import { useCallback } from 'react';
import { Button } from '@openbitfun/ui';
import { Sparkles } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { labels } from '../catalog/labels';
import { openChatWithSettingsPrompt } from '../pages/shared/SettingsPage';
import { settingsCopy } from '../pages/shared/settingsCopy';
import { useSettingsStore } from '../settingsStore';
import type { SettingsPageProps, SettingsSectionId } from '../settingsTypes';
import Appearance from './appearance/Appearance';
import { openHome, useRoute } from './navigation';
import { SettingsPageHeader, SettingsSubPage } from './primitives';
import { parentDrillIdFor } from './subPageStack';

const SUBPAGE_META: Readonly<Record<string, { sectionId?: SettingsSectionId; rowId: string }>> = {
  'sidebar-navigation': { sectionId: 'sidebar-navigation', rowId: 'appearance.sidebar' },
  characters: { rowId: 'appearance.characters' },
  'desktop-cards': { sectionId: 'desktop-cards', rowId: 'appearance.cards' },
};

export default function AppearancePage(_props: SettingsPageProps) {
  const { i18n } = useI18n('settings/appearance');
  const copy = labels(i18n.language);
  const route = useRoute();
  const s = (en: string, cn: string, tw: string) => settingsCopy(i18n.language, en, cn, tw);

  const open = useCallback((id: string) => {
    const meta = SUBPAGE_META[id];
    useSettingsStore.getState().openDestination(
      { pageId: 'application.appearance', ...(meta?.sectionId && { sectionId: meta.sectionId }) },
      getInteractionMotion(),
      { subPage: id, rowId: meta?.rowId ?? id },
    );
  }, []);

  const showSubPage = Boolean(
    route.subPage
    && (route.subPage !== 'desktop-cards' || isDesktopRuntime())
    && route.subPage in SUBPAGE_META,
  );

  if (showSubPage && route.subPage) {
    return (
      <SettingsSubPage
        parent={copy.appearance}
        onBack={() => openHome('appearance', parentDrillIdFor(route))}
      >
        <div className="sv-sheet" data-settings-v2-subpage={route.subPage}>
          <Appearance subPage={route.subPage} open={open} />
        </div>
      </SettingsSubPage>
    );
  }

  const askAiPrompt = s(
    'Help me adjust the app appearance, such as switching themes or changing the UI font size.',
    '帮我调整一下界面外观，比如切换主题或调整全局字号。',
    '幫我調整一下介面外觀，例如切換主題或調整全域字型大小。',
  );

  return (
    <div className="sv-sheet" data-settings-v2-page="appearance">
      <SettingsPageHeader
        title={copy.appearance}
        description={copy.appearanceHint}
        actions={(
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => openChatWithSettingsPrompt(askAiPrompt)}
          >
            <Sparkles size={14} aria-hidden="true" />
            <span>{s('Configure with AI', '让 AI 帮我配', '讓 AI 幫我設定')}</span>
          </Button>
        )}
      />
      <Appearance open={open} />
    </div>
  );
}
