import { Icon } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { labels } from '../../catalog/labels';
import { members } from '../../catalog/pagesComposer';
import { getSettingsPageManifest } from '../../settingsRegistry';
import { useSettingsStore } from '../../settingsStore';
import { SettingsDrillRow, SettingsPageHeader, SettingsRowGroup } from '../primitives';
import { toolsCopy } from './copy';
import './tools.scss';

/** Tools & Extensions hub after promoting MCP, ACP, and Browser & Desktop Control to top-level nav. */
export function ToolsHubPage() {
  const { t, i18n } = useTranslation('settings');
  const copy = toolsCopy(i18n?.language);
  const navLabels = labels(i18n?.language);
  const items = members('tools');

  return (
    <div className="sv-sheet" data-settings-v2-hub="tools" data-testid="tools-hub-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={navLabels.tools} description={copy.hubHint} />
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
