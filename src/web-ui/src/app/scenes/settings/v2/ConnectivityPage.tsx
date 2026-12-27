import { useCallback } from 'react';
import { useI18n } from '@/infrastructure/i18n';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { labels } from '../catalog/labels';
import { useSettingsStore } from '../settingsStore';
import type { SettingsPageProps, SettingsSectionId } from '../settingsTypes';
import Connectivity from './connectivity/Connectivity';
import { connectivityCopy } from './connectivity/copy';
import { openHome, useRoute } from './navigation';
import { SettingsPageHeader, SettingsSubPage } from './primitives';
import { parentDrillIdFor } from './subPageStack';

const SUBPAGE_META: Readonly<Record<string, { sectionId?: SettingsSectionId; rowId: string }>> = {
  weixin: { sectionId: 'weixin', rowId: 'conn.weixin' },
  mobile: { rowId: 'conn.mobile' },
  ssh: { rowId: 'conn.ssh' },
};

export default function ConnectivityPage(_props: SettingsPageProps) {
  const { i18n } = useI18n('settings');
  const copy = labels(i18n.language);
  const route = useRoute();

  const open = useCallback((id: string) => {
    const meta = SUBPAGE_META[id];
    useSettingsStore.getState().openDestination(
      { pageId: 'application.remote', ...(meta?.sectionId && { sectionId: meta.sectionId }) },
      getInteractionMotion(),
      { subPage: id, rowId: meta?.rowId ?? id },
    );
  }, []);

  if (route.subPage && route.subPage in SUBPAGE_META) {
    const subKey = route.subPage as 'weixin' | 'mobile' | 'ssh';
    const subMeta = SUBPAGE_META[subKey];
    const subCopy = connectivityCopy(i18n.language);
    return (
      <SettingsSubPage
        parent={copy.connectivity}
        onBack={() => openHome('connectivity', parentDrillIdFor(route))}
      >
        <div className="sv-sheet" data-settings-v2-subpage={route.subPage}>
          <SettingsPageHeader
            title={copy[subMeta.rowId as keyof typeof copy]}
            description={subCopy(subKey)}
          />
          <Connectivity subPage={route.subPage} open={open} />
        </div>
      </SettingsSubPage>
    );
  }

  return (
    <div className="sv-sheet" data-settings-v2-page="connectivity">
      <SettingsPageHeader title={copy.connectivity} description={copy.connectivityHint} />
      <Connectivity open={open} />
    </div>
  );
}
