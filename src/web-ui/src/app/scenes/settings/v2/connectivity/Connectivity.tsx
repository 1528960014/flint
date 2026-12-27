import { Fragment, useEffect, useState, useSyncExternalStore } from 'react';
import { MessageCircle, Server, Smartphone } from 'lucide-react';
import { sshApi } from '@/features/ssh-remote/sshApi';
import { mobileGatewayAPI, type MobileGatewayStatusResult } from '@/infrastructure/api/service-api/MobileGatewayAPI';
import { remoteConnectAPI, type WeixinStatus } from '@/infrastructure/api/service-api/RemoteConnectAPI';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import WeixinConnectSection from '../../pages/application/WeixinConnectSection';
import { SettingsDrillRow, SettingsRowGroup } from '../primitives';
import { connectivityCopy } from './copy';
import { MobileSection } from './MobileSection';
import { ProxySection } from './ProxySection';
import { SshSection } from './SshSection';

interface Props {
  subPage?: string;
  open: (id: string) => void;
}

export default function Connectivity({ subPage, open }: Props) {
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  switch (subPage) {
    case 'weixin':
      return <div key={scope.epoch} className="sv-embedded"><WeixinConnectSection /></div>;
    case 'mobile':
      return <div key={scope.epoch} className="sv-embedded"><MobileSection /></div>;
    case 'ssh':
      return <div key={scope.epoch} className="sv-embedded"><SshSection /></div>;
    default:
      return <Fragment key={scope.epoch}>
        <ProxySection />
        <DeviceRows open={open} />
      </Fragment>;
  }
}

function DeviceRows({ open }: Pick<Props, 'open'>) {
  const { t, i18n } = useI18n('settings');
  const copy = connectivityCopy(i18n.language);
  const [weixin, setWeixin] = useState<WeixinStatus>();
  const [mobile, setMobile] = useState<MobileGatewayStatusResult>();
  const [count, setCount] = useState<number>();

  useEffect(() => {
    const scope = getActiveSurfaceScope();
    let active = true;
    const current = () => active && scope.isCurrent();
    // A missing bridge must not mask the other two services or imply that it is off.
    void sshApi.listSavedConnections().then(items => {
      if (current() && Array.isArray(items)) setCount(items.length);
    }).catch(() => undefined);
    void remoteConnectAPI.weixinStatus().then(status => {
      if (current()) setWeixin(previous => previous ?? status);
    }).catch(() => undefined);
    void mobileGatewayAPI.getStatus().then(status => {
      if (current()) setMobile(previous => previous ?? status);
    }).catch(() => undefined);
    const stopWeixin = remoteConnectAPI.onWeixinStatusChanged(status => {
      if (current()) setWeixin(status);
    });
    const stopMobile = mobileGatewayAPI.onStatusChanged(status => {
      if (current()) setMobile({ state: 'available', status });
    });
    return () => { active = false; stopWeixin(); stopMobile(); };
  }, []);

  const weixinStatus = !weixin ? undefined
    : !weixin.has_credentials ? t('remoteDevices.weixin.badgeDisconnected')
    : weixin.requires_login ? t('remoteDevices.weixin.badgeRelogin')
    : weixin.connected ? t('remoteDevices.weixin.badgeConnected') : t('remoteDevices.weixin.badgeStandby');
  const gatewayStatus = !mobile ? undefined
    : mobile.state === 'unavailable' ? t('remoteDevices.mobileGateway.badgeUnavailable')
    : !mobile.status.enabled ? t('remoteDevices.mobileGateway.badgeDisabled')
    : mobile.status.lanListening || mobile.status.relayConnected ? t('remoteDevices.mobileGateway.badgeRunning')
    : t('remoteDevices.mobileGateway.badgeStarting');

  return <SettingsRowGroup title={t('navigation.pages.remote.label')}>
    <SettingsDrillRow id="conn.weixin" icon={<MessageCircle size={17} />} status={weixinStatus}
      summary={weixin?.active_assistant_name || copy('weixin')} onClick={() => open('weixin')} />
    <SettingsDrillRow id="conn.ssh" icon={<Server size={17} />} count={count}
      summary={copy('ssh')} onClick={() => open('ssh')} />
    <SettingsDrillRow id="conn.mobile" icon={<Smartphone size={17} />} status={gatewayStatus}
      summary={copy('mobile')} onClick={() => open('mobile')} />
  </SettingsRowGroup>;
}
