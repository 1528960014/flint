import { useCallback, useEffect, useRef, useState } from 'react';
import { StatusPill, Switch } from '@openbitfun/ui';
import { remoteConnectAPI, type RemoteConnectStatus } from '@/infrastructure/api/service-api/RemoteConnectAPI';
import { ConfigPageRow, ConfigRetryState } from '@/infrastructure/config/components/common';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { useSettingsApply } from '../../hooks/useSettingsApply';
import MobileGatewaySection from '../../pages/application/MobileGatewaySection';
import { connectivityCopy } from './copy';

export function MobileSection() {
  const { t, i18n } = useI18n('settings');
  const copy = connectivityCopy(i18n.language);
  const scope = getActiveSurfaceScope();
  const [status, setStatus] = useState<RemoteConnectStatus>();
  const [failed, setFailed] = useState(false);
  const version = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++version.current;
    try {
      const next = await remoteConnectAPI.getStatus();
      if (!scope.isCurrent() || request !== version.current) return;
      setStatus(next);
      setFailed(false);
    } catch {
      if (scope.isCurrent() && request === version.current) setFailed(true);
    }
  }, [scope]);
  useEffect(() => {
    void refresh();
    return () => { ++version.current; };
  }, [refresh]);

  const control = useSettingsApply<boolean>({
    value: status?.remote_control_allowed ?? false,
    onCommit: async allowed => {
      if (typeof status?.remote_control_allowed !== 'boolean' || !scope.isCurrent()) {
        throw new Error(copy('relayFailed'));
      }
      try {
        await remoteConnectAPI.setRemoteControlAllowed(allowed);
      } catch {
        throw new Error(t('remoteDevices.companion.saveFailed'));
      }
      if (!scope.isCurrent()) return;
      ++version.current;
      setStatus(previous => previous && { ...previous, remote_control_allowed: allowed });
    },
  });

  return <MobileGatewaySection onRefreshExtra={refresh} legacyRows={<>
    {failed && <ConfigRetryState message={copy('relayFailed')} retryLabel={t('remoteDevices.actions.retry')}
      onRetry={() => void refresh()} />}
    {status && <ConfigPageRow label={t('remoteDevices.companion.status')} align="center"
      description={status.bot_connected
        ? t('remoteDevices.companion.botConnected', { bot: status.bot_connected })
        : t('remoteDevices.companion.clientsDesc', { count: status.clients?.length ?? 0 })}>
      <StatusPill tone={status.relay_connected ? 'success' : 'neutral'}>
        {status.relay_connected ? t('remoteDevices.companion.connected') : t('remoteDevices.companion.standby')}
      </StatusPill>
    </ConfigPageRow>}
    {typeof status?.remote_control_allowed === 'boolean' && <>
      <ConfigPageRow label={t('remoteDevices.companion.allowControl')} description={copy('relayOnly')} align="center">
        {control.saved && <span role="status">{t('remoteDevices.companion.saved')}</span>}
        <Switch aria-label={t('remoteDevices.companion.allowControl')} checked={control.value}
          disabled={failed || control.pending} onChange={event => void control.apply(event.target.checked)} />
      </ConfigPageRow>
      {control.error && <ConfigRetryState message={control.error} retryLabel={t('remoteDevices.actions.retry')}
        onRetry={control.retry} />}
    </>}
  </>} />;
}
