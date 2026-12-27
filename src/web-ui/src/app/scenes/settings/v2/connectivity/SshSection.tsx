import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, StatusPill } from '@openbitfun/ui';
import { PlugZap, Plus, RefreshCw, Server, Trash2, Unplug } from 'lucide-react';
import { savedConnectionConfig } from '@/features/ssh-remote/savedConnectionConfig';
import { sshApi } from '@/features/ssh-remote/sshApi';
import type { PortForward, SavedConnection } from '@/features/ssh-remote/types';
import {
  ConfigEmptyState, ConfigLoadingState, ConfigPageRow, ConfigPageSection, ConfigPageSectionStack, ConfigRetryState,
} from '@/infrastructure/config/components/common';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { useNotification } from '@/shared/notification-system';
import { connectivityCopy } from './copy';
import { SshHostDialog } from './SshHostDialog';

const endpoint = (item: SavedConnection) => `${item.username}@${item.host}:${item.port}`;
const actions = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 } as const;

export function SshSection() {
  const { t, i18n } = useI18n('settings');
  const copy = connectivityCopy(i18n.language);
  const notification = useNotification();
  const scope = getActiveSurfaceScope();
  const [connections, setConnections] = useState<SavedConnection[]>();
  const [forwards, setForwards] = useState<PortForward[]>([]);
  const [hostsFailed, setHostsFailed] = useState(false);
  const [forwardsFailed, setForwardsFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string>();
  const version = useRef(0);
  const refresh = useCallback(async () => {
    if (!scope.isCurrent()) return;
    const request = ++version.current;
    setLoading(true);
    const [hosts, tunnels] = await Promise.allSettled([
      sshApi.listSavedConnections(), sshApi.listPortForwards(),
    ]);
    if (!scope.isCurrent() || request !== version.current) return;
    if (hosts.status === 'fulfilled' && Array.isArray(hosts.value)) {
      setConnections(hosts.value);
      setHostsFailed(false);
    } else setHostsFailed(true);
    if (tunnels.status === 'fulfilled' && Array.isArray(tunnels.value)) {
      setForwards(tunnels.value);
      setForwardsFailed(false);
    } else setForwardsFailed(true);
    setLoading(false);
  }, [scope]);

  useEffect(() => {
    void refresh();
    return () => { ++version.current; };
  }, [refresh]);

  async function run(id: string, fallback: string, action: () => Promise<string>) {
    if (busy || loading || !scope.isCurrent()) return;
    const request = version.current;
    setBusy(id);
    try {
      const message = await action();
      if (scope.isCurrent() && request === version.current) notification.success(message);
    } catch (error) {
      if (scope.isCurrent() && request === version.current) {
        notification.error(error instanceof Error ? error.message : fallback);
      }
    } finally {
      if (scope.isCurrent()) setBusy(undefined);
    }
  }

  function test(connection: SavedConnection) {
    const failure = t('remoteDevices.ssh.testFailed');
    void run(`test:${connection.id}`, failure, async () => {
      const report = await sshApi.testConnection(savedConnectionConfig(connection));
      if (!report.success) throw new Error(report.stages.find(stage => !stage.success)?.error || failure);
      return t('remoteDevices.ssh.testSuccess', { name: connection.name || connection.host });
    });
  }

  async function remove(connection: SavedConnection) {
    const request = version.current;
    const confirmed = await confirmDanger(t('remoteDevices.ssh.deleteTitle'), t('remoteDevices.ssh.deleteConfirm', {
      name: connection.name || connection.host, endpoint: endpoint(connection),
    }));
    if (!confirmed || request !== version.current) return;
    void run(`delete:${connection.id}`, t('remoteDevices.ssh.deleteFailed'), async () => {
      await sshApi.deleteConnection(connection.id);
      setConnections(items => items?.filter(item => item.id !== connection.id));
      return t('remoteDevices.ssh.deleted');
    });
  }

  function stop(id: string) {
    void run(`stop:${id}`, t('remoteDevices.forwards.stopFailed'), async () => {
      await sshApi.stopPortForward(id);
      setForwards(items => items.filter(item => item.id !== id));
      return t('remoteDevices.forwards.stopped');
    });
  }

  const disabled = loading || Boolean(busy);
  const retry = (message: string) => <ConfigRetryState message={message} loading={disabled}
    retryLabel={t('remoteDevices.actions.retry')} onRetry={() => void refresh()} />;

  return <ConfigPageSectionStack style={{ fontVariantNumeric: 'tabular-nums' }}>
    <ConfigPageSection title={t('remoteDevices.ssh.title')} description={t('remoteDevices.ssh.description')}
      extra={<div style={actions}>
        <Button size="sm" variant="outline" leadingIcon={<RefreshCw size={14} />} disabled={disabled}
          onClick={() => void refresh()}>{t('remoteDevices.actions.refresh')}</Button>
        <Button size="sm" variant="primary" leadingIcon={<Plus size={14} />} disabled={disabled}
          onClick={() => setAdding(true)}>{t('remoteDevices.ssh.add')}</Button>
      </div>}>
      {hostsFailed && retry(t('remoteDevices.ssh.loadFailed'))}
      {loading && !connections && <ConfigLoadingState label={t('remoteDevices.ssh.loading')} rows={3} />}
      {connections?.length === 0 && !hostsFailed && <ConfigEmptyState icon={<Server size={20} />}
        description={t('remoteDevices.ssh.empty')} />}
      {connections?.map(item => <ConfigPageRow key={item.id} label={item.name || item.host}
        description={endpoint(item)} align="center" balanced>
        <div style={actions}>
          <StatusPill tone="neutral">{item.authType.type}</StatusPill>
          <Button size="sm" variant="outline" leadingIcon={<PlugZap size={14} />} disabled={disabled || hostsFailed}
            loading={busy === `test:${item.id}`} onClick={() => test(item)}>{t('remoteDevices.ssh.test')}</Button>
          <Button size="sm" variant="outline" tone="danger" leadingIcon={<Trash2 size={14} />}
            disabled={disabled || hostsFailed} loading={busy === `delete:${item.id}`}
            onClick={() => void remove(item)}>{t('remoteDevices.ssh.delete')}</Button>
        </div>
      </ConfigPageRow>)}
    </ConfigPageSection>
    {(forwards.length > 0 || forwardsFailed) && <ConfigPageSection title={t('remoteDevices.forwards.title')}
      description={t('remoteDevices.forwards.description')}>
      {forwardsFailed && retry(copy('forwardsFailed'))}
      {forwards.map(item => <ConfigPageRow key={item.id} align="center"
        label={item.label || `${item.localHost}:${item.localPort} → ${item.remoteHost}:${item.remotePort}`}
        description={`${item.direction.toUpperCase()} · ${copy('active')}: ${item.activeConnections}`}>
        <Button size="sm" variant="outline" tone="danger" leadingIcon={<Unplug size={14} />}
          loading={busy === `stop:${item.id}`} disabled={disabled || forwardsFailed}
          onClick={() => stop(item.id)}>{t('remoteDevices.forwards.stop')}</Button>
      </ConfigPageRow>)}
    </ConfigPageSection>}
    {adding && <SshHostDialog close={() => setAdding(false)} refresh={refresh} />}
  </ConfigPageSectionStack>;
}
