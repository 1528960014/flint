import { useEffect, useRef, useState } from 'react';
import { NumberInput, Switch } from '@openbitfun/ui';
import { ConfigLoadingState, ConfigPageRow, ConfigPageSection, ConfigRetryState } from '@/infrastructure/config/components/common';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { notificationService } from '@/shared/notification-system';

import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';

interface Budget {
  enabled?: boolean;
  threshold_tokens?: number | null;
  reserve_tokens?: number;
  keep_recent_tokens?: number;
}

export default function CompactionSection() {
  const anchor = useSettingsSectionAnchor('compaction');
  const { t } = useI18n('settings/models');
  const [budget, setBudget] = useState<Budget>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  useEffect(() => {
    const scope = getActiveSurfaceScope();
    let mounted = true;
    setFailed(false);
    void configManager.getOptionalConfig<Budget>('ai.compaction').then(value => {
      if (mounted && scope.isCurrent()) setBudget(value ?? {});
    }, () => { if (mounted && scope.isCurrent()) setFailed(true); });
    return () => { mounted = false; };
  }, [attempt]);

  async function save<K extends keyof Budget>(key: K, value: Budget[K]) {
    if (!budget || writing.current) return;
    const scope = getActiveSurfaceScope();
    writing.current = true;
    setSaving(true);
    try {
      // Write only this key. In particular, preserve custom per-model overrides.
      await configManager.setConfig(`ai.compaction.${key}`, value);
      if (scope.isCurrent()) setBudget(prev => ({ ...prev, [key]: value }));
    } catch {
      if (scope.isCurrent()) notificationService.error(t('promptSuggestion.messages.saveFailed'));
    } finally {
      writing.current = false;
      if (scope.isCurrent()) setSaving(false);
    }
  }
  return <ConfigPageSection id={anchor} title={t('compaction.title')}>
    {!budget ? failed
      ? <ConfigRetryState message={t('promptSuggestion.loadFailedLocked')} retryLabel={t('promptSuggestion.retry')} onRetry={() => retry(i => i + 1)} />
      : <ConfigLoadingState label={t('promptSuggestion.loading')} />
      : <>
        <ConfigPageRow label={t('compaction.enabled')} description={t('compaction.policy')} align="center">
          <Switch checked={budget.enabled ?? true} disabled={saving} aria-label={t('compaction.enabled')}
            onChange={e => void save('enabled', e.currentTarget.checked)} />
        </ConfigPageRow>
        {([
          ['threshold_tokens', t('compaction.threshold'), 0],
          ['reserve_tokens', t('compaction.reserve'), 16384],
          ['keep_recent_tokens', t('compaction.keep'), 20000],
        ] as const).map(([key, label, fallback]) => <ConfigPageRow key={key} label={label} align="center">
          <NumberInput aria-label={label} size="sm" variant="compact" min={0} value={budget[key] ?? fallback}
            disabled={saving} onValueChange={n => {
              if (Number.isSafeInteger(n) && n >= 0) void save(key, key === 'threshold_tokens' && n === 0 ? null : n);
            }} />
        </ConfigPageRow>)}
      </>}
  </ConfigPageSection>;
}
