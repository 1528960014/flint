import { Button } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { labels } from '../catalog/labels';
import AppUpdateSettingsSection from '../pages/application/AppUpdateSettingsSection';
import { useSettingsSectionAnchor } from '../pages/shared/useSettingsSectionAnchor';
import type { SettingsPageProps } from '../settingsTypes';
import General from './general/General';
import { useRoute } from './navigation';
import { SettingsPageHeader, SettingsRow, SettingsRowGroup } from './primitives';

function UpdatesAboutView() {
  const { t, i18n } = useTranslation('settings');
  const copy = labels(i18n.language);
  const updatesAnchor = useSettingsSectionAnchor('updates');
  const desktop = isDesktopRuntime();

  return (
    <div className="sv-sheet" data-settings-v2-page="updates-about">
      <SettingsPageHeader title={copy['updates-about']} />
      {desktop && (
        <div id={updatesAnchor} data-setting-row="updates" className="sv-group">
          <AppUpdateSettingsSection />
        </div>
      )}
      <SettingsRowGroup title={t('about.title')}>
        <SettingsRow id="about" width="choice" description={t('about.openSource')}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => window.dispatchEvent(new CustomEvent('nav:show-about'))}
          >
            {t('about.title')}
          </Button>
        </SettingsRow>
      </SettingsRowGroup>
    </div>
  );
}

export default function GeneralPage(_props: SettingsPageProps) {
  const { i18n } = useTranslation('settings');
  const copy = labels(i18n.language);
  const route = useRoute();

  if (route.page === 'updates-about') {
    return <UpdatesAboutView />;
  }

  return (
    <div className="sv-sheet" data-settings-v2-page="general">
      <SettingsPageHeader title={copy.general} description={copy.generalHint} />
      <General />
    </div>
  );
}
