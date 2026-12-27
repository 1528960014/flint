import { Button } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { labels } from '../../catalog/labels';
import AppUpdateSettingsSection from '../../pages/application/AppUpdateSettingsSection';
import { settingsCopy } from '../../pages/shared/settingsCopy';
import type { SettingsPageProps } from '../../settingsTypes';
import { SettingsPageHeader, SettingsRow, SettingsRowGroup } from '../primitives';

/** Updates & About v2: update channel, auto-download, check updates and license/version facts. */
export default function UpdatesAboutPage(_props: SettingsPageProps) {
  const { i18n } = useTranslation('settings');
  const navLabels = labels(i18n?.language);
  const s = (en: string, cn: string, tw: string) => settingsCopy(i18n?.language, en, cn, tw);

  const openAboutDialog = () => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('nav:show-about'));
    }
  };

  return (
    <div className="sv-sheet" data-settings-v2-page="updates-about" data-testid="updates-about-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={navLabels['updates-about']} />
      <div id="settings-section-updates" className="sv-embedded">
        <AppUpdateSettingsSection />
      </div>
      <SettingsRowGroup title={s('About Flint', '关于 Flint', '關於 Flint')}>
        <SettingsRow id="about.product" title={s('Product', '产品', '產品')}>
          <span>Flint Desktop</span>
        </SettingsRow>
        <SettingsRow id="about.license" title={s('License', '开源许可', '開源授權')}>
          <span>MIT License (evolved from OpenBitFun)</span>
        </SettingsRow>
        <SettingsRow id="about.details" title={s('Version & acknowledgements', '版本与致谢', '版本與致謝')}>
          <Button size="sm" variant="outline" onClick={openAboutDialog}>
            {s('Open About dialog', '打开关于窗口', '開啟關於視窗')}
          </Button>
        </SettingsRow>
      </SettingsRowGroup>
    </div>
  );
}
