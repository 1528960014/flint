import { useTranslation } from 'react-i18next';
import { labels } from '../../catalog/labels';
import DiagnosticsSettingsPage from '../../pages/data/DiagnosticsSettingsPage';
import type { SettingsPageProps } from '../../settingsTypes';
import { SettingsPageHeader } from '../primitives';

/** Diagnostics & Logs v2: log level, sensitive trace toggle and redacted diagnostics export. */
export default function DiagnosticsPage(_props: SettingsPageProps) {
  const { i18n } = useTranslation('settings');
  const navLabels = labels(i18n?.language);

  return (
    <div className="sv-sheet" data-settings-v2-page="diagnostics" data-testid="diagnostics-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={navLabels.diagnostics} />
      <div className="sv-embedded">
        <DiagnosticsSettingsPage embedded />
      </div>
    </div>
  );
}
