import { useSyncExternalStore } from 'react';
import { GalleryVerticalEnd, ListOrdered, Palette } from 'lucide-react';
import { useSidebarNavigation } from '@/app/navigation/useSidebarNavigation';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import DesktopCardsSettingsSection from '../../pages/application/DesktopCardsSettingsSection';
import SidebarSettingsSection from '../../pages/application/SidebarSettingsSection';
import { SettingsDrillRow, SettingsPageHeader, SettingsRowGroup } from '../primitives';
import { Characters } from './Characters';
import { SkinRow, SidebarStyleRow } from './PreviewRows';
import { PrismTuningRows } from './PrismTuningRows';
import { ChatWidthRow, EffortRow, FontSizeRow } from './ReadingRows';
import { appearanceCopy } from './copy';
import '../../pages/application/AppearanceSettingsPage.scss';
import './Appearance.scss';

interface Props {
  subPage?: string;
  open: (id: string) => void;
}

export default function Appearance({ subPage, open }: Props) {
  const { i18n } = useI18n('settings/appearance');
  const copy = appearanceCopy(i18n.language);
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  if (subPage === 'sidebar-navigation') {
    return <div key={scope.epoch} className="flint-appearance-detail"
      data-openbitfun-component="appearance-settings" data-openbitfun-part="content">
      <SettingsPageHeader title={copy.sidebar} />
      <SidebarSettingsSection />
    </div>;
  }
  if (subPage === 'characters') {
    return <div key={scope.epoch} className="flint-appearance-detail flint-appearance-detail--packs"
      data-openbitfun-component="appearance-settings" data-openbitfun-part="content">
      <Characters />
    </div>;
  }
  if (subPage === 'desktop-cards' && isDesktopRuntime()) {
    return <div key={scope.epoch} className="flint-appearance-detail"
      data-openbitfun-component="appearance-settings" data-openbitfun-part="content">
      <SettingsPageHeader title={copy.cards} />
      <DesktopCardsSettingsSection />
    </div>;
  }
  return <AppearanceOverview key={scope.epoch} open={open} />;
}

function AppearanceOverview({ open }: Pick<Props, 'open'>) {
  const { i18n } = useI18n('settings/appearance');
  const copy = appearanceCopy(i18n.language);
  const { pinnedIds } = useSidebarNavigation();
  // The overview is always pinned. Rail plugins are not managed by this editor.
  const pinnedCount = 1 + pinnedIds.filter(id => !id.startsWith('plugin.')).length;
  return (
    <div data-openbitfun-component="appearance-settings" data-openbitfun-part="content">
      <SettingsRowGroup>
        <SkinRow />
        <PrismTuningRows />
        <FontSizeRow />
        <ChatWidthRow />
      </SettingsRowGroup>
      <SettingsRowGroup title={copy.layout}>
        <SidebarStyleRow />
        <EffortRow />
      </SettingsRowGroup>
      <SettingsRowGroup title={copy.personalize}>
        <SettingsDrillRow id="appearance.sidebar" icon={<ListOrdered size={17} aria-hidden="true" />}
          summary={copy.sidebar} count={pinnedCount} onClick={() => open('sidebar-navigation')} />
        <SettingsDrillRow id="appearance.characters" icon={<Palette size={17} aria-hidden="true" />}
          summary={copy.characters} onClick={() => open('characters')} />
        {isDesktopRuntime() && (
          <SettingsDrillRow id="appearance.cards" icon={<GalleryVerticalEnd size={17} aria-hidden="true" />}
            summary={copy.cards} onClick={() => open('desktop-cards')} />
        )}
      </SettingsRowGroup>
    </div>
  );
}
