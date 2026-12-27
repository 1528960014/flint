import { useTranslation } from 'react-i18next';
import { labels } from '../../catalog/labels';
import ExternalAgentsSettingsPage from '../../pages/tools/ExternalAgentsSettingsPage';
import type { SettingsPageProps } from '../../settingsTypes';
import { SettingsPageHeader } from '../primitives';

/**
 * ACP v2 entry wrapper using embedded presentation (single scroll & single header),
 * preserving local/accounts/ssh/json deep links and SharedJsonConfigModal guards.
 */
export default function AcpSubPage(props: SettingsPageProps) {
  const { i18n } = useTranslation('settings');
  const navLabels = labels(i18n?.language);

  return (
    <div className="sv-sheet" data-settings-v2-page="acp" data-testid="acp-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={navLabels.acp} />
      <div className="sv-embedded">
        <ExternalAgentsSettingsPage {...props} embedded />
      </div>
    </div>
  );
}
