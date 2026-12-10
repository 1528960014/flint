import { useStore } from 'zustand';
import { Switch } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { ConfigPageRow, ConfigPageSection } from '@/infrastructure/config/components/common';
import { effortVisualsStore } from '@/infrastructure/appearance/preferences/effortVisualsStore';

export default function EffortVisualsSettingsSection() {
  const { t } = useI18n('settings/appearance');
  const enabled = useStore(effortVisualsStore, state => state.enabled);
  const setEnabled = useStore(effortVisualsStore, state => state.setEnabled);

  return (
    <ConfigPageSection id="effort-visuals" title={t('effortVisuals.title')}>
      <ConfigPageRow
        label={t('effortVisuals.label')}
        description={t('effortVisuals.description')}
        align="center"
        compact
      >
        <Switch
          checked={enabled}
          onChange={event => setEnabled(event.currentTarget.checked)}
          aria-label={t('effortVisuals.label')}
          data-testid="effort-visuals-switch"
        />
      </ConfigPageRow>
    </ConfigPageSection>
  );
}
