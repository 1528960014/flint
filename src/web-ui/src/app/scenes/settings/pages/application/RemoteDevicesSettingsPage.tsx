import React, { useCallback, useEffect, useState } from 'react';
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  NumberInput,
  Select,
  StatusPill,
  Switch,
} from '@openbitfun/ui';
import { Plus, PlugZap, RefreshCw, Server, Smartphone, Trash2, Unplug } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { sshApi } from '@/features/ssh-remote/sshApi';
import type { PortForward, SavedConnection, SSHAuthMethod, SSHConnectionConfig } from '@/features/ssh-remote/types';
import { remoteConnectAPI, type RemoteConnectStatus } from '@/infrastructure/api/service-api/RemoteConnectAPI';
import {
  ConfigEmptyState,
  ConfigLoadingState,
  ConfigPageRow,
  ConfigPageSection,
  ConfigPageSectionStack,
  ConfigRetryState,
} from '@/infrastructure/config/components/common';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';
import { SettingsPage } from '../shared/SettingsPage';
import MobileGatewaySection from './MobileGatewaySection';
import WeixinConnectSection from './WeixinConnectSection';

const log = createLogger('RemoteDevicesSettingsPage');

type SimpleAuthKind = 'Agent' | 'PrivateKey' | 'Password';

export const RemoteDevicesSection: React.FC = () => {
  const { t } = useTranslation('settings');
  const remoteAnchor = useSettingsSectionAnchor('remote-devices');
  const weixinAnchor = useSettingsSectionAnchor('weixin');
  const notification = useNotification();
  const [connections, setConnections] = useState<SavedConnection[]>([]);
  const [portForwards, setPortForwards] = useState<PortForward[]>([]);
  const [remoteStatus, setRemoteStatus] = useState<RemoteConnectStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [savingRemoteAllowed, setSavingRemoteAllowed] = useState(false);

  const [addOpen, setAddOpen] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftHost, setDraftHost] = useState('');
  const [draftPort, setDraftPort] = useState(22);
  const [draftUser, setDraftUser] = useState('root');
  const [draftAuthKind, setDraftAuthKind] = useState<SimpleAuthKind>('Agent');
  const [draftKeyPath, setDraftKeyPath] = useState('~/.ssh/id_ed25519');
  const [draftPassword, setDraftPassword] = useState('');
  const [savingHost, setSavingHost] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const [list, forwards, status] = await Promise.all([
        sshApi.listSavedConnections(),
        sshApi.listPortForwards().catch(() => [] as PortForward[]),
        remoteConnectAPI.getStatus().catch(() => null),
      ]);
      setConnections(Array.isArray(list) ? list : []);
      setPortForwards(Array.isArray(forwards) ? forwards : []);
      setRemoteStatus(status);
    } catch (error) {
      log.warn('Failed to load remote/device data', error);
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSaveNewHost = useCallback(async () => {
    const host = draftHost.trim();
    const username = draftUser.trim();
    if (!host || !username) {
      notification.warning(t('remoteDevices.ssh.requiredFields', { defaultValue: '请填写主机地址与用户名' }));
      return;
    }
    let auth: SSHAuthMethod;
    if (draftAuthKind === 'Password') {
      auth = { type: 'Password', password: draftPassword };
    } else if (draftAuthKind === 'PrivateKey') {
      auth = { type: 'PrivateKey', keyPath: draftKeyPath.trim() || '~/.ssh/id_ed25519' };
    } else {
      auth = { type: 'Agent' };
    }
    const config: SSHConnectionConfig = {
      id: `ssh-${Date.now()}`,
      name: draftName.trim() || host,
      host,
      port: Math.max(1, Math.min(65535, Math.round(draftPort || 22))),
      username,
      auth,
    };
    setSavingHost(true);
    try {
      await sshApi.saveConnection(config);
      notification.success(t('remoteDevices.ssh.saved', { defaultValue: '已保存 SSH 主机配置' }));
      setAddOpen(false);
      setDraftName('');
      setDraftHost('');
      setDraftPort(22);
      setDraftPassword('');
      await loadAll();
    } catch (error) {
      log.error('Failed to save SSH connection', error);
      notification.error(error instanceof Error ? error.message : t('remoteDevices.ssh.saveFailed', { defaultValue: '保存 SSH 主机失败' }));
    } finally {
      setSavingHost(false);
    }
  }, [draftAuthKind, draftHost, draftKeyPath, draftName, draftPassword, draftPort, draftUser, loadAll, notification, t]);

  const handleTest = useCallback(async (conn: SavedConnection) => {
    setTestingId(conn.id);
    try {
      const auth: SSHAuthMethod = conn.authType.type === 'PrivateKey'
        ? { type: 'PrivateKey', keyPath: conn.authType.keyPath, certificatePath: conn.authType.certificatePath }
        : conn.authType.type === 'Agent'
          ? { type: 'Agent', keyFingerprint: conn.authType.keyFingerprint }
          : conn.authType.type === 'None'
            ? { type: 'None' }
            : { type: 'Password', password: '' };
      const report = await sshApi.testConnection({
        id: conn.id,
        name: conn.name,
        host: conn.host,
        port: conn.port,
        username: conn.username,
        auth,
        defaultWorkspace: conn.defaultWorkspace,
        proxyJump: conn.proxyJump,
        proxyCommand: conn.proxyCommand,
      });
      if (report.success) {
        notification.success(t('remoteDevices.ssh.testSuccess', {
          name: conn.name || conn.host,
          defaultValue: `SSH 握手成功：${conn.name || conn.host}`,
        }));
      } else {
        const failedStage = report.stages.find((s) => !s.success);
        notification.error(failedStage?.error || t('remoteDevices.ssh.testFailed', { defaultValue: 'SSH 连通测试失败' }));
      }
    } catch (error) {
      notification.error(error instanceof Error ? error.message : t('remoteDevices.ssh.testFailed', { defaultValue: 'SSH 连通测试失败' }));
    } finally {
      setTestingId(null);
    }
  }, [notification, t]);

  const handleDelete = useCallback(async (conn: SavedConnection) => {
    const ok = await confirmDanger(
      t('remoteDevices.ssh.deleteTitle', { defaultValue: '删除 SSH 主机配置？' }),
      t('remoteDevices.ssh.deleteConfirm', {
        name: conn.name || conn.host,
        endpoint: `${conn.username}@${conn.host}:${conn.port}`,
        defaultValue: `确定删除已保存的连接「${conn.name || conn.host}」(${conn.username}@${conn.host}:${conn.port})？`,
      }),
    );
    if (!ok) return;
    setDeletingId(conn.id);
    try {
      await sshApi.deleteConnection(conn.id);
      setConnections((prev) => prev.filter((item) => item.id !== conn.id));
      notification.success(t('remoteDevices.ssh.deleted', { defaultValue: '已删除 SSH 主机配置' }));
    } catch (error) {
      log.error('Failed to delete SSH connection', error);
      notification.error(error instanceof Error ? error.message : t('remoteDevices.ssh.deleteFailed', { defaultValue: '删除失败' }));
    } finally {
      setDeletingId(null);
    }
  }, [notification, t]);

  const handleStopForward = useCallback(async (forwardId: string) => {
    try {
      await sshApi.stopPortForward(forwardId);
      setPortForwards((prev) => prev.filter((f) => f.id !== forwardId));
      notification.success(t('remoteDevices.forwards.stopped', { defaultValue: '已停止端口转发' }));
    } catch (error) {
      notification.error(error instanceof Error ? error.message : t('remoteDevices.forwards.stopFailed', { defaultValue: '停止端口转发失败' }));
    }
  }, [notification, t]);

  const handleToggleRemoteControl = useCallback(async (allowed: boolean) => {
    setSavingRemoteAllowed(true);
    try {
      await remoteConnectAPI.setRemoteControlAllowed(allowed);
      setRemoteStatus((prev) => (prev ? { ...prev, remote_control_allowed: allowed } : prev));
      notification.success(t('remoteDevices.companion.saved', { defaultValue: '已更新远端控制权限' }));
    } catch (error) {
      notification.error(error instanceof Error ? error.message : t('remoteDevices.companion.saveFailed', { defaultValue: '更新远端控制权限失败' }));
    } finally {
      setSavingRemoteAllowed(false);
    }
  }, [notification, t]);

  return (
    <>
      <ConfigPageSectionStack id={remoteAnchor}>
        <ConfigPageSection
          title={t('remoteDevices.ssh.title', { defaultValue: 'SSH 远程主机' })}
          description={t('remoteDevices.ssh.description', { defaultValue: '统一查看、添加、测试与管理本机已保存的 SSH 连接（工作区与 ACP 远程视图共用）' })}
          extra={(
            <div style={{ display: 'flex', gap: 8 }}>
              <Button
                size="sm"
                variant="outline"
                leadingIcon={<RefreshCw size={14} />}
                disabled={loading}
                onClick={() => void loadAll()}
              >
                {t('remoteDevices.actions.refresh', { defaultValue: '刷新' })}
              </Button>
              <Button
                size="sm"
                variant="primary"
                leadingIcon={<Plus size={14} />}
                onClick={() => setAddOpen(true)}
              >
                {t('remoteDevices.ssh.add', { defaultValue: '添加主机' })}
              </Button>
            </div>
          )}
        >
          {loading ? (
            <ConfigLoadingState label={t('remoteDevices.ssh.loading', { defaultValue: '正在读取 SSH 连接…' })} rows={3} />
          ) : loadFailed ? (
            <ConfigRetryState
              message={t('remoteDevices.ssh.loadFailed', { defaultValue: '无法读取 SSH 主机列表' })}
              retryLabel={t('remoteDevices.actions.retry', { defaultValue: '重试' })}
              onRetry={() => void loadAll()}
            />
          ) : connections.length === 0 ? (
            <ConfigEmptyState
              icon={<Server size={20} />}
              description={t('remoteDevices.ssh.empty', { defaultValue: '暂无已保存的 SSH 主机，点击右上角「添加主机」即可新增。' })}
            />
          ) : (
            connections.map((conn) => (
              <ConfigPageRow
                key={conn.id}
                label={conn.name || conn.host}
                description={`${conn.username}@${conn.host}:${conn.port}`}
                align="center"
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <StatusPill tone="neutral">{conn.authType.type}</StatusPill>
                  <Button
                    size="sm"
                    variant="outline"
                    leadingIcon={<PlugZap size={14} />}
                    loading={testingId === conn.id}
                    disabled={testingId !== null || deletingId === conn.id}
                    onClick={() => void handleTest(conn)}
                  >
                    {t('remoteDevices.ssh.test', { defaultValue: '测试' })}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    tone="danger"
                    leadingIcon={<Trash2 size={14} />}
                    disabled={deletingId === conn.id}
                    onClick={() => void handleDelete(conn)}
                  >
                    {t('remoteDevices.ssh.delete', { defaultValue: '删除' })}
                  </Button>
                </div>
              </ConfigPageRow>
            ))
          )}
        </ConfigPageSection>

        {portForwards.length > 0 && (
          <ConfigPageSection
            title={t('remoteDevices.forwards.title', { defaultValue: '活跃端口转发' })}
            description={t('remoteDevices.forwards.description', { defaultValue: '当前 SSH 隧道正在运行的端口映射' })}
          >
            {portForwards.map((pf) => (
              <ConfigPageRow
                key={pf.id}
                label={pf.label || `${pf.localHost}:${pf.localPort} → ${pf.remoteHost}:${pf.remotePort}`}
                description={`${pf.direction.toUpperCase()} · ${pf.activeConnections} active`}
                align="center"
              >
                <Button
                  size="sm"
                  variant="outline"
                  tone="danger"
                  leadingIcon={<Unplug size={14} />}
                  onClick={() => void handleStopForward(pf.id)}
                >
                  {t('remoteDevices.forwards.stop', { defaultValue: '停止' })}
                </Button>
              </ConfigPageRow>
            ))}
          </ConfigPageSection>
        )}

        <div id={weixinAnchor}><WeixinConnectSection /></div>

        <MobileGatewaySection
          onRefreshExtra={loadAll}
          legacyRows={(
            <>
              <ConfigPageRow
                label={t('remoteDevices.companion.status', { defaultValue: 'Relay 与伴侣连接状态' })}
                description={remoteStatus?.bot_connected
                  ? t('remoteDevices.companion.botConnected', { bot: remoteStatus.bot_connected, defaultValue: `已连接 Bot：${remoteStatus.bot_connected}` })
                  : t('remoteDevices.companion.clientsDesc', { count: remoteStatus?.clients?.length ?? 0, defaultValue: `当前已连远端客户端：${remoteStatus?.clients?.length ?? 0}` })}
                align="center"
              >
                <StatusPill tone={remoteStatus?.relay_connected ? 'success' : 'neutral'}>
                  <Smartphone size={12} style={{ marginRight: 4 }} />
                  {remoteStatus?.relay_connected
                    ? t('remoteDevices.companion.connected', { defaultValue: 'Relay 已连接' })
                    : t('remoteDevices.companion.standby', { defaultValue: '待命' })}
                </StatusPill>
              </ConfigPageRow>
              {remoteStatus && typeof remoteStatus.remote_control_allowed === 'boolean' && (
                <ConfigPageRow
                  label={t('remoteDevices.companion.allowControl', { defaultValue: '允许远端设备操控本机' })}
                  description={t('remoteDevices.companion.allowControlLegacyDesc', { defaultValue: '仅作用于旧版 Relay 连接；关闭时旧版远端客户端不可下发写指令（不影响新版手机网关）' })}
                  align="center"
                >
                  <Switch
                    checked={remoteStatus.remote_control_allowed}
                    disabled={savingRemoteAllowed}
                    onChange={(e) => void handleToggleRemoteControl(e.target.checked)}
                  />
                </ConfigPageRow>
              )}
            </>
          )}
        />
      </ConfigPageSectionStack>

      <Dialog open={addOpen} onOpenChange={setAddOpen} size="sm">
        <DialogHeader>
          <DialogTitle>{t('remoteDevices.ssh.addDialogTitle', { defaultValue: '添加 SSH 远程主机' })}</DialogTitle>
          <DialogClose />
        </DialogHeader>
        <DialogBody>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 'var(--openbitfun-font-size-xs)', color: 'var(--openbitfun-color-content-secondary)' }}>
                {t('remoteDevices.ssh.name', { defaultValue: '备注名称' })}
              </span>
              <Input
                size="sm"
                value={draftName}
                placeholder="dev-server"
                onChange={(e) => setDraftName(e.target.value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 'var(--openbitfun-font-size-xs)', color: 'var(--openbitfun-color-content-secondary)' }}>
                {t('remoteDevices.ssh.host', { defaultValue: '主机地址' })}
              </span>
              <Input
                size="sm"
                value={draftHost}
                placeholder="192.0.2.10"
                onChange={(e) => setDraftHost(e.target.value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 'var(--openbitfun-font-size-xs)', color: 'var(--openbitfun-color-content-secondary)' }}>
                {t('remoteDevices.ssh.port', { defaultValue: '端口' })}
              </span>
              <NumberInput
                size="sm"
                value={draftPort}
                min={1}
                max={65535}
                onValueChange={(val) => setDraftPort(Math.round(val))}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 'var(--openbitfun-font-size-xs)', color: 'var(--openbitfun-color-content-secondary)' }}>
                {t('remoteDevices.ssh.username', { defaultValue: '用户名' })}
              </span>
              <Input
                size="sm"
                value={draftUser}
                placeholder="ubuntu"
                onChange={(e) => setDraftUser(e.target.value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 'var(--openbitfun-font-size-xs)', color: 'var(--openbitfun-color-content-secondary)' }}>
                {t('remoteDevices.ssh.authType', { defaultValue: '认证方式' })}
              </span>
              <Select
                size="sm"
                value={draftAuthKind}
                options={[
                  { value: 'Agent', label: 'SSH Agent' },
                  { value: 'PrivateKey', label: t('remoteDevices.ssh.authPrivateKey', { defaultValue: '私钥文件' }) },
                ]}
                onValueChange={(val) => setDraftAuthKind(String(Array.isArray(val) ? val[0] : val) as SimpleAuthKind)}
              />
            </label>
            {draftAuthKind === 'PrivateKey' && (
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span style={{ fontSize: 'var(--openbitfun-font-size-xs)', color: 'var(--openbitfun-color-content-secondary)' }}>
                  {t('remoteDevices.ssh.keyPath', { defaultValue: '私钥路径' })}
                </span>
                <Input
                  size="sm"
                  value={draftKeyPath}
                  placeholder="~/.ssh/id_ed25519"
                  onChange={(e) => setDraftKeyPath(e.target.value)}
                />
              </label>
            )}
            {draftAuthKind === 'Password' && (
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span style={{ fontSize: 'var(--openbitfun-font-size-xs)', color: 'var(--openbitfun-color-content-secondary)' }}>
                  {t('remoteDevices.ssh.password', { defaultValue: '密码' })}
                </span>
                <Input
                  size="sm"
                  type="password"
                  value={draftPassword}
                  onChange={(e) => setDraftPassword(e.target.value)}
                />
              </label>
            )}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={() => setAddOpen(false)}>
            {t('remoteDevices.actions.cancel', { defaultValue: '取消' })}
          </Button>
          <Button size="sm" variant="primary" loading={savingHost} onClick={() => void handleSaveNewHost()}>
            {t('remoteDevices.actions.save', { defaultValue: '保存' })}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
};

const RemoteDevicesSettingsPage: React.FC = () => (
  <SettingsPage pageId="tools.desktop-control">
    <RemoteDevicesSection />
  </SettingsPage>
);

export default RemoteDevicesSettingsPage;
