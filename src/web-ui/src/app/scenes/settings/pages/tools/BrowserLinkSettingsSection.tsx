import { useStore } from 'zustand';
import { Switch } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { ConfigPageRow, ConfigPageSection } from '@/infrastructure/config/components/common';
import { browserLinkPreferenceStore } from '@/infrastructure/config/services/browserLinkPreference';

export default function BrowserLinkSettingsSection() {
  const { t } = useI18n('settings/runtime');
  const target = useStore(browserLinkPreferenceStore, state => state.target);
  const setTarget = useStore(browserLinkPreferenceStore, state => state.setTarget);
  const useBuiltIn = target === 'builtin';

  return (
    <ConfigPageSection title={t('browserLinks.sectionTitle')}>
      <ConfigPageRow
        label={t('browserLinks.useBuiltInBrowser')}
        description={t('browserLinks.useBuiltInBrowserDesc')}
        align="center"
      >
        <div
          className="openbitfun-runtime-settings__row-control"
          data-openbitfun-component="runtime-settings"
          data-openbitfun-part="control"
        >
          <Switch
            aria-label={t('browserLinks.useBuiltInBrowser')}
            checked={useBuiltIn}
            onChange={(e) => setTarget(e.target.checked ? 'builtin' : 'external')}
          />
        </div>
      </ConfigPageRow>
    </ConfigPageSection>
  );
}
