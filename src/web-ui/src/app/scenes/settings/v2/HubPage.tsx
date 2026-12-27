import { Icon } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { labels } from '../catalog/labels';
import { members, type Page } from '../catalog/pagesComposer';
import { getSettingsPageManifest } from '../settingsRegistry';
import { useSettingsStore } from '../settingsStore';
import { SettingsDrillRow, SettingsPageHeader, SettingsRowGroup } from './primitives';

interface HubPageProps {
  page: Page;
}

/** Hub overview for multi-page v2 categories (devtools / tools / storage) prior to Wave 4 inline migration. */
export function HubPage({ page }: HubPageProps) {
  const { t, i18n } = useTranslation('settings');
  const copy = labels(i18n.language);
  const items = members(page);

  return (
    <div className="sv-sheet" data-settings-v2-hub={page}>
      <SettingsPageHeader title={copy[page]} />
      <SettingsRowGroup>
        {items.map(pageId => {
          const manifest = getSettingsPageManifest(pageId);
          return (
            <SettingsDrillRow
              key={pageId}
              id={pageId}
              title={t(manifest.labelKey)}
              summary={t(manifest.descriptionKey, { defaultValue: '' }) || undefined}
              icon={<Icon glyph={manifest.icon} size="sm" />}
              onClick={() => useSettingsStore.getState().openDestination(
                { pageId },
                getInteractionMotion(),
                { rowId: pageId },
              )}
            />
          );
        })}
      </SettingsRowGroup>
    </div>
  );
}
