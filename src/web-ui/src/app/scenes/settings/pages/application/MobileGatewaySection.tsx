import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  StatusPill,
  Switch,
} from '@openbitfun/ui';
import {
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Globe,
  QrCode,
  RefreshCw,
  ShieldOff,
  Smartphone,
  Unplug,
  Wifi,
} from 'lucide-react';
import {
  buildSafeQrSvgDataUri,
  mobileGatewayAPI,
  type MobileGatewayStatus,
  type MobilePairingQrResult,
  type TrustedMobileDevice,
} from '@/infrastructure/api/service-api/MobileGatewayAPI';
import {
  ConfigEmptyState,
  ConfigLoadingState,
  ConfigMessage,
  ConfigPageRow,
  ConfigPageSection,
  ConfigRetryState,
} from '@/infrastructure/config/components/common';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { useSettingsDraft } from '@/infrastructure/config/settingsDraftRegistry';
import { useI18n } from '@/infrastructure/i18n';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import './MobileGatewaySection.scss';

const log = createLogger('MobileGatewaySection');

export interface MobileGatewaySectionProps {
  /** Optional legacy rows rendered below the gateway controls to keep backward compatibility. */
  legacyRows?: React.ReactNode;
  /** Optional callback triggered when the user clicks the section refresh action. */
  onRefreshExtra?: () => void | Promise<void>;
}

type LoadState = 'loading' | 'available' | 'unavailable' | 'error';

export function formatDeviceFingerprint(clientId: string): string {
  const trimmed = clientId.trim();
  if (trimmed.length <= 14) {
    return trimmed;
  }
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-6)}`;
}

export function formatCountdownSeconds(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy selection copy.
    }
  }
  if (typeof document === 'undefined') {
    return false;
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function validateRelayUrl(raw: string): boolean {
  if (!raw) return true;
  return /^(?:wss?|https?):\/\/\S+$/i.test(raw);
}

export const MobileGatewaySection: React.FC<MobileGatewaySectionProps> = ({
  legacyRows,
  onRefreshExtra,
}) => {
  const { t, formatDate } = useI18n('settings');
  const notification = useNotification();

  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [status, setStatus] = useState<MobileGatewayStatus | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [draftHostName, setDraftHostName] = useState('');
  const [draftLanPort, setDraftLanPort] = useState(18790);
  const [draftRelayUrl, setDraftRelayUrl] = useState('');
  const [configDirty, setConfigDirty] = useState(false);

  const [togglingEnabled, setTogglingEnabled] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [disconnectingAll, setDisconnectingAll] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const [qrOpen, setQrOpen] = useState(false);
  const [qrLoading, setQrLoading] = useState(false);
  const [qrError, setQrError] = useState<string | null>(null);
  const [qrResult, setQrResult] = useState<MobilePairingQrResult | null>(null);
  const [remainingSecs, setRemainingSecs] = useState(0);
  const [copiedUri, setCopiedUri] = useState(false);
  const [copiedEndpoint, setCopiedEndpoint] = useState<string | null>(null);
  const [newlyPairedDevice, setNewlyPairedDevice] = useState<TrustedMobileDevice | null>(null);

  const mountedRef = useRef(true);
  const configDirtyRef = useRef(false);
  const qrOpenRef = useRef(false);
  const baselineDeviceIdsRef = useRef<Set<string>>(new Set());
  const loadRequestSeqRef = useRef(0);
  const qrRequestSeqRef = useRef(0);
  const applyIncomingStatusRef = useRef<(next: MobileGatewayStatus, forceDraftSync?: boolean) => void>(() => {});
  const loadStatusRef = useRef<(isManualRefresh?: boolean) => Promise<void>>(async () => {});

  useEffect(() => {
    configDirtyRef.current = configDirty;
  }, [configDirty]);

  useEffect(() => {
    qrOpenRef.current = qrOpen;
  }, [qrOpen]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncDraftFromStatus = useCallback((next: MobileGatewayStatus, force = false) => {
    if (!force && configDirtyRef.current) {
      return;
    }
    setDraftHostName(next.hostName || '');
    setDraftLanPort(next.lanPort > 0 ? next.lanPort : 18790);
    setDraftRelayUrl(next.relayUrl ?? '');
    setConfigDirty(false);
  }, []);

  const applyIncomingStatus = useCallback((next: MobileGatewayStatus, forceDraftSync = false) => {
    setStatus(next);
    setLoadState('available');
    syncDraftFromStatus(next, forceDraftSync);

    if (qrOpenRef.current) {
      const added = next.trustedDevices.find(
        (dev) => !baselineDeviceIdsRef.current.has(dev.clientId),
      );
      if (added) {
        baselineDeviceIdsRef.current.add(added.clientId);
        setNewlyPairedDevice(added);
        notification.success(
          t('remoteDevices.mobileGateway.pairedToast', {
            name: added.clientName,
            defaultValue: `已配对新手机：${added.clientName}`,
          }),
        );
      }
    }
  }, [notification, syncDraftFromStatus, t]);

  const loadStatus = useCallback(async (isManualRefresh = false) => {
    const reqSeq = ++loadRequestSeqRef.current;
    if (isManualRefresh) {
      setRefreshing(true);
    } else {
      setLoadState('loading');
    }
    try {
      const result = await mobileGatewayAPI.getStatus();
      if (!mountedRef.current || reqSeq !== loadRequestSeqRef.current) return;
      if (result.state === 'unavailable') {
        setStatus(null);
        setLoadState('unavailable');
      } else {
        setStatus(result.status);
        setLoadState('available');
        syncDraftFromStatus(result.status, !isManualRefresh);
      }
    } catch (error) {
      log.warn('Failed to fetch mobile gateway status', error);
      if (!mountedRef.current || reqSeq !== loadRequestSeqRef.current) return;
      if (isManualRefresh) {
        notification.error(
          error instanceof Error
            ? error.message
            : t('remoteDevices.mobileGateway.refreshFailed', { defaultValue: '刷新手机伴侣网关状态失败' }),
        );
      } else {
        setLoadState('error');
      }
    } finally {
      if (mountedRef.current && reqSeq === loadRequestSeqRef.current) {
        setRefreshing(false);
      }
    }
  }, [notification, syncDraftFromStatus, t]);

  useEffect(() => {
    applyIncomingStatusRef.current = applyIncomingStatus;
  }, [applyIncomingStatus]);

  useEffect(() => {
    loadStatusRef.current = loadStatus;
  }, [loadStatus]);

  useEffect(() => {
    void loadStatusRef.current(false);
    const unlisten = mobileGatewayAPI.onStatusChanged((nextStatus) => {
      if (!mountedRef.current) return;
      applyIncomingStatusRef.current(nextStatus, false);
    });
    return () => {
      unlisten();
    };
  }, []);

  // Countdown timer anchored monotonically when the QR payload arrives so clock skew cannot jump it.
  useEffect(() => {
    if (!qrOpen || !qrResult) {
      setRemainingSecs(0);
      return;
    }
    const anchorMonoMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const initialRemaining = Math.max(0, qrResult.expiresAt - Math.floor(Date.now() / 1000));
    const updateRemaining = () => {
      const nowMonoMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const elapsedSecs = Math.max(0, (nowMonoMs - anchorMonoMs) / 1000);
      setRemainingSecs(Math.max(0, Math.round(initialRemaining - elapsedSecs)));
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [qrOpen, qrResult]);

  const handleRefreshAll = useCallback(async () => {
    await Promise.all([
      loadStatus(true),
      onRefreshExtra ? Promise.resolve(onRefreshExtra()).catch(() => undefined) : Promise.resolve(),
    ]);
  }, [loadStatus, onRefreshExtra]);

  const handleToggleEnabled = useCallback(async (enabled: boolean) => {
    setTogglingEnabled(true);
    try {
      const next = await mobileGatewayAPI.configure({ enabled });
      if (!mountedRef.current) return;
      applyIncomingStatus(next, false);
      notification.success(
        enabled
          ? t('remoteDevices.mobileGateway.enabledToast', { defaultValue: '已开启手机伴侣网关' })
          : t('remoteDevices.mobileGateway.disabledToast', { defaultValue: '已关闭手机伴侣网关' }),
      );
    } catch (error) {
      log.error('Failed to toggle mobile gateway', error);
      notification.error(
        error instanceof Error
          ? error.message
          : t('remoteDevices.mobileGateway.toggleFailed', { defaultValue: '切换手机伴侣网关失败' }),
      );
    } finally {
      if (mountedRef.current) {
        setTogglingEnabled(false);
      }
    }
  }, [applyIncomingStatus, notification, t]);

  const handleSaveConfig = useCallback(async (): Promise<boolean> => {
    const trimmedRelay = draftRelayUrl.trim();
    if (!validateRelayUrl(trimmedRelay)) {
      notification.warning(
        t('remoteDevices.mobileGateway.invalidRelayUrl', {
          defaultValue: 'Relay 地址需以 wss://、ws://、https:// 或 http:// 开头',
        }),
      );
      return false;
    }
    const normalizedPort = Number.isFinite(draftLanPort)
      ? Math.max(0, Math.min(65535, Math.round(draftLanPort)))
      : 18790;
    const trimmedHostName = draftHostName.trim();

    setSavingConfig(true);
    try {
      const next = await mobileGatewayAPI.configure({
        lanPort: normalizedPort,
        hostName: trimmedHostName,
        relayUrl: trimmedRelay ? trimmedRelay : null,
      });
      if (!mountedRef.current) return false;
      applyIncomingStatus(next, true);
      notification.success(
        t('remoteDevices.mobileGateway.configSaved', { defaultValue: '已保存手机伴侣网关配置' }),
      );
      return true;
    } catch (error) {
      log.error('Failed to save mobile gateway config', error);
      notification.error(
        error instanceof Error
          ? error.message
          : t('remoteDevices.mobileGateway.configSaveFailed', { defaultValue: '保存网关配置失败' }),
      );
      return false;
    } finally {
      if (mountedRef.current) {
        setSavingConfig(false);
      }
    }
  }, [applyIncomingStatus, draftHostName, draftLanPort, draftRelayUrl, notification, t]);

  const discardConfigDraft = useCallback(() => {
    if (status) {
      syncDraftFromStatus(status, true);
    }
  }, [status, syncDraftFromStatus]);

  useSettingsDraft({
    id: 'mobile-gateway-config',
    pageId: 'application.network',
    label: t('remoteDevices.companion.title', { defaultValue: '手机伴侣与多设备互联' }),
    dirty: configDirty,
    saving: savingConfig,
    save: handleSaveConfig,
    discard: discardConfigDraft,
    enabled: loadState === 'available' && status !== null,
  });

  const generatePairingQr = useCallback(async (ensureEnabled: boolean) => {
    const reqSeq = ++qrRequestSeqRef.current;
    setQrLoading(true);
    setQrError(null);
    setCopiedUri(false);
    try {
      let currentStatus = status;
      if (ensureEnabled && (!currentStatus || !currentStatus.enabled)) {
        const enabledStatus = await mobileGatewayAPI.configure({ enabled: true });
        if (!mountedRef.current || reqSeq !== qrRequestSeqRef.current) return;
        currentStatus = enabledStatus;
        applyIncomingStatus(enabledStatus, false);
      }
      if (currentStatus) {
        baselineDeviceIdsRef.current = new Set(
          currentStatus.trustedDevices.map((item) => item.clientId),
        );
      }
      const nextQr = await mobileGatewayAPI.createPairingQr({ includeRelay: true });
      if (!mountedRef.current || reqSeq !== qrRequestSeqRef.current) return;
      setQrResult(nextQr);
    } catch (error) {
      log.error('Failed to generate pairing QR', error);
      if (!mountedRef.current || reqSeq !== qrRequestSeqRef.current) return;
      const msg = error instanceof Error
        ? error.message
        : t('remoteDevices.mobileGateway.qrFailed', { defaultValue: '生成配对二维码失败' });
      setQrError(msg);
      notification.error(msg);
    } finally {
      if (mountedRef.current && reqSeq === qrRequestSeqRef.current) {
        setQrLoading(false);
      }
    }
  }, [applyIncomingStatus, notification, status, t]);

  const handleOpenPairingDialog = useCallback(() => {
    setNewlyPairedDevice(null);
    setQrResult(null);
    setQrError(null);
    setCopiedUri(false);
    baselineDeviceIdsRef.current = new Set(
      (status?.trustedDevices ?? []).map((item) => item.clientId),
    );
    setQrOpen(true);
    void generatePairingQr(true);
  }, [generatePairingQr, status]);

  const handleQrOpenChange = useCallback((open: boolean) => {
    setQrOpen(open);
    if (!open) {
      qrRequestSeqRef.current += 1;
    }
  }, []);

  const handleCopyUri = useCallback(async () => {
    if (!qrResult?.qrUri) return;
    const ok = await copyToClipboard(qrResult.qrUri);
    if (ok) {
      setCopiedUri(true);
      notification.success(
        t('remoteDevices.mobileGateway.uriCopied', { defaultValue: '已复制配对链接' }),
      );
      window.setTimeout(() => {
        if (mountedRef.current) {
          setCopiedUri(false);
        }
      }, 2000);
    } else {
      notification.error(
        t('remoteDevices.mobileGateway.copyFailed', { defaultValue: '复制失败，请手动选中复制' }),
      );
    }
  }, [notification, qrResult, t]);

  const handleCopyEndpoint = useCallback(async (url: string) => {
    const ok = await copyToClipboard(url);
    if (ok) {
      setCopiedEndpoint(url);
      notification.success(
        t('remoteDevices.mobileGateway.endpointCopied', { defaultValue: '已复制局域网地址' }),
      );
      window.setTimeout(() => {
        if (mountedRef.current) {
          setCopiedEndpoint((prev) => (prev === url ? null : prev));
        }
      }, 1800);
    }
  }, [notification, t]);

  const handleDisconnectAll = useCallback(async () => {
    const confirmed = await confirmDanger(
      t('remoteDevices.mobileGateway.disconnectAllTitle', { defaultValue: '断开全部已连接手机？' }),
      t('remoteDevices.mobileGateway.disconnectAllConfirm', { defaultValue: '当前所有在线手机会话将立即断开，需重新连接（不会移除已保存的信任配对）。' }),
    );
    if (!confirmed || !mountedRef.current) return;
    setDisconnectingAll(true);
    try {
      const res = await mobileGatewayAPI.disconnectAll();
      if (!mountedRef.current) return;
      notification.success(
        t('remoteDevices.mobileGateway.disconnectedAll', {
          count: res.disconnected,
          defaultValue: `已断开 ${res.disconnected} 台在线手机`,
        }),
      );
      await loadStatus(true);
    } catch (error) {
      log.error('Failed to disconnect all mobile devices', error);
      notification.error(
        error instanceof Error
          ? error.message
          : t('remoteDevices.mobileGateway.disconnectAllFailed', { defaultValue: '断开设备失败' }),
      );
    } finally {
      if (mountedRef.current) {
        setDisconnectingAll(false);
      }
    }
  }, [loadStatus, notification, t]);

  const handleRevokeDevice = useCallback(async (device: TrustedMobileDevice) => {
    const confirmed = await confirmDanger(
      t('remoteDevices.mobileGateway.revokeTitle', { defaultValue: '移除手机信任？' }),
      t('remoteDevices.mobileGateway.revokeConfirm', {
        name: device.clientName,
        id: formatDeviceFingerprint(device.clientId),
        defaultValue: `移除后「${device.clientName}」(${formatDeviceFingerprint(device.clientId)}) 将立即断开连接，需重新扫码配对才可访问本机。`,
      }),
    );
    if (!confirmed) return;

    setRevokingId(device.clientId);
    try {
      await mobileGatewayAPI.revokeDevice(device.clientId);
      if (!mountedRef.current) return;
      setStatus((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          connectedClientIds: prev.connectedClientIds.filter((id) => id !== device.clientId),
          trustedDevices: prev.trustedDevices.filter((item) => item.clientId !== device.clientId),
        };
      });
      notification.success(
        t('remoteDevices.mobileGateway.revokedToast', {
          name: device.clientName,
          defaultValue: `已移除「${device.clientName}」的信任权限`,
        }),
      );
    } catch (error) {
      log.error('Failed to revoke trusted device', error);
      notification.error(
        error instanceof Error
          ? error.message
          : t('remoteDevices.mobileGateway.revokeFailed', { defaultValue: '移除信任失败' }),
      );
    } finally {
      if (mountedRef.current) {
        setRevokingId(null);
      }
    }
  }, [notification, t]);

  const qrImageSrc = useMemo(
    () => buildSafeQrSvgDataUri(qrResult?.qrSvg),
    [qrResult?.qrSvg],
  );

  const onlineDeviceCount = useMemo(() => {
    if (!status) return 0;
    const onlineFromDevices = status.trustedDevices.filter((dev) => dev.online).length;
    return Math.max(onlineFromDevices, status.connectedClientIds.length);
  }, [status]);

  const formatLastSeen = useCallback((unixSeconds: number) => {
    if (!unixSeconds || unixSeconds <= 0) {
      return t('remoteDevices.mobileGateway.neverSeen', { defaultValue: '暂无活跃记录' });
    }
    return formatDate(unixSeconds * 1000, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }, [formatDate, t]);

  const sectionStatusPill = useMemo(() => {
    if (loadState === 'unavailable') {
      return (
        <StatusPill tone="warning">
          {t('remoteDevices.mobileGateway.badgeUnavailable', { defaultValue: '服务未升级' })}
        </StatusPill>
      );
    }
    if (loadState !== 'available' || !status) {
      return null;
    }
    if (!status.enabled) {
      return (
        <StatusPill tone="neutral">
          {t('remoteDevices.mobileGateway.badgeDisabled', { defaultValue: '已关闭' })}
        </StatusPill>
      );
    }
    if (status.lanListening || status.relayConnected) {
      return (
        <StatusPill tone="success">
          {t('remoteDevices.mobileGateway.badgeRunning', { defaultValue: '运行中' })}
        </StatusPill>
      );
    }
    return (
      <StatusPill tone="warning">
        {t('remoteDevices.mobileGateway.badgeStarting', { defaultValue: '启动中' })}
      </StatusPill>
    );
  }, [loadState, status, t]);

  const renderDeviceTransportPill = (device: TrustedMobileDevice) => {
    if (!device.online) {
      return (
        <StatusPill tone="neutral">
          {t('remoteDevices.mobileGateway.transportOffline', { defaultValue: '离线' })}
        </StatusPill>
      );
    }
    if (device.transport === 'lan') {
      return (
        <StatusPill tone="success">
          <Wifi size={12} className="mobile-gateway__pill-icon" />
          {t('remoteDevices.mobileGateway.transportLan', { defaultValue: '局域网' })}
        </StatusPill>
      );
    }
    if (device.transport === 'relay') {
      return (
        <StatusPill tone="info">
          <Globe size={12} className="mobile-gateway__pill-icon" />
          {t('remoteDevices.mobileGateway.transportRelay', { defaultValue: '中继' })}
        </StatusPill>
      );
    }
    return (
      <StatusPill tone="success">
        {t('remoteDevices.mobileGateway.transportOnline', { defaultValue: '在线' })}
      </StatusPill>
    );
  };

  const qrExpired = Boolean(qrResult && remainingSecs <= 0);

  return (
    <div
      data-openbitfun-component="mobile-gateway-settings"
      data-openbitfun-part="root"
    >
      <ConfigPageSection
        className="mobile-gateway"
        title={t('remoteDevices.companion.title', { defaultValue: '手机伴侣与多设备互联' })}
        titleSuffix={sectionStatusPill}
        description={t('remoteDevices.companion.description', {
          defaultValue: '通过局域网直连或中继隧道与 Flint 手机端端到端加密配对，随时查看对话、审批与后台任务',
        })}
        extra={loadState === 'available' ? (
          <div className="mobile-gateway__header-actions" data-openbitfun-component="mobile-gateway-settings" data-openbitfun-part="headerActions">
            <Button
              size="sm"
              variant="outline"
              leadingIcon={<RefreshCw size={14} />}
              loading={refreshing}
              onClick={() => void handleRefreshAll()}
            >
              {t('remoteDevices.actions.refresh', { defaultValue: '刷新' })}
            </Button>
            <Button
              size="sm"
              variant="primary"
              leadingIcon={<QrCode size={14} />}
              disabled={togglingEnabled}
              onClick={handleOpenPairingDialog}
            >
              {t('remoteDevices.mobileGateway.pairNewPhone', { defaultValue: '配对新手机（二维码）' })}
            </Button>
          </div>
        ) : undefined}
      >
        {loadState === 'loading' ? (
          <ConfigLoadingState
            label={t('remoteDevices.mobileGateway.loading', { defaultValue: '正在读取手机伴侣网关状态…' })}
            rows={3}
          />
        ) : loadState === 'error' ? (
          <ConfigRetryState
            message={t('remoteDevices.mobileGateway.loadFailed', { defaultValue: '无法读取手机伴侣网关状态' })}
            retryLabel={t('remoteDevices.actions.retry', { defaultValue: '重试' })}
            onRetry={() => void loadStatus(false)}
          />
        ) : loadState === 'unavailable' ? (
          <div className="mobile-gateway__message-wrap">
            <ConfigMessage
              message={{
                type: 'info',
                text: t('remoteDevices.mobileGateway.unavailableDesc', {
                  defaultValue: '当前后台服务版本暂不支持手机扫码网关（mobile_gateway），升级 Flint 桌面端服务后即可使用。',
                }),
              }}
            />
          </div>
        ) : status ? (
          <>
            <ConfigPageRow
              label={t('remoteDevices.mobileGateway.enableLabel', { defaultValue: '启用手机伴侣网关' })}
              description={status.enabled
                ? t('remoteDevices.mobileGateway.enableDescOn', {
                    port: status.lanPort,
                    hostId: formatDeviceFingerprint(status.hostId),
                    defaultValue: `主机指纹 ${formatDeviceFingerprint(status.hostId)} · ${status.lanListening ? `局域网监听端口 ${status.lanPort}` : '等待局域网监听就绪'}`,
                  })
                : t('remoteDevices.mobileGateway.enableDescOff', {
                    defaultValue: '开启后允许已配对手机通过端到端加密通道连接本机',
                  })}
              align="center"
            >
              <Switch
                aria-label={t('remoteDevices.mobileGateway.enableLabel', { defaultValue: '启用手机伴侣网关' })}
                checked={status.enabled}
                disabled={togglingEnabled}
                onChange={(e) => void handleToggleEnabled(e.target.checked)}
              />
            </ConfigPageRow>

            {status.lastError && (
              <div className="mobile-gateway__message-wrap">
                <ConfigMessage
                  message={{
                    type: 'error',
                    text: status.lastError,
                  }}
                />
              </div>
            )}

            <ConfigPageRow
              label={t('remoteDevices.mobileGateway.lanUrlsLabel', { defaultValue: '本机局域网入口 (LAN)' })}
              description={t('remoteDevices.mobileGateway.lanUrlsDesc', {
                defaultValue: '同一 Wi-Fi 下手机优先通过局域网直连，低延迟且不经过中继服务器',
              })}
              align="start"
            >
              {status.lanUrls.length > 0 ? (
                <div className="mobile-gateway__endpoints">
                  {status.lanUrls.map((url) => (
                    <div key={url} className="mobile-gateway__endpoint-item">
                      <span className="mobile-gateway__mono">{url}</span>
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label={t('remoteDevices.mobileGateway.copyEndpoint', { defaultValue: '复制地址' })}
                        leadingIcon={copiedEndpoint === url ? <Check size={12} /> : <Copy size={12} />}
                        onClick={() => void handleCopyEndpoint(url)}
                      >
                        {copiedEndpoint === url
                          ? t('remoteDevices.mobileGateway.copied', { defaultValue: '已复制' })
                          : t('remoteDevices.mobileGateway.copy', { defaultValue: '复制' })}
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <span className="mobile-gateway__muted">
                  {status.enabled
                    ? t('remoteDevices.mobileGateway.noLanUrl', { defaultValue: '未检测到可用局域网地址' })
                    : t('remoteDevices.mobileGateway.gatewayStopped', { defaultValue: '网关未开启' })}
                </span>
              )}
            </ConfigPageRow>

            <ConfigPageRow
              label={t('remoteDevices.mobileGateway.relayStatusLabel', { defaultValue: '中继隧道状态 (Relay)' })}
              description={status.relayUrl
                ? status.relayUrl
                : t('remoteDevices.mobileGateway.relayUnconfigured', {
                    defaultValue: '未配置中继地址（仅限局域网访问）',
                  })}
              align="center"
            >
              <StatusPill
                tone={status.relayConnected ? 'success' : status.relayUrl && status.enabled ? 'warning' : 'neutral'}
              >
                <Globe size={12} className="mobile-gateway__pill-icon" />
                {status.relayConnected
                  ? t('remoteDevices.mobileGateway.relayConnected', { defaultValue: '中继已连接' })
                  : status.relayUrl
                    ? (status.enabled
                        ? t('remoteDevices.mobileGateway.relayConnecting', { defaultValue: '重连中' })
                        : t('remoteDevices.mobileGateway.relayStandby', { defaultValue: '已配置（待开启）' }))
                    : t('remoteDevices.mobileGateway.relayNone', { defaultValue: '仅局域网' })}
              </StatusPill>
            </ConfigPageRow>

            <div className="mobile-gateway__config-panel">
              <div className="mobile-gateway__config-grid">
                <label className="mobile-gateway__field">
                  <span className="mobile-gateway__field-label">
                    {t('remoteDevices.mobileGateway.hostNameLabel', { defaultValue: '主机显示名称' })}
                  </span>
                  <Input
                    size="sm"
                    value={draftHostName}
                    placeholder="Flint Desktop"
                    onChange={(e) => {
                      setDraftHostName(e.target.value);
                      setConfigDirty(true);
                    }}
                  />
                </label>

                <label className="mobile-gateway__field">
                  <span className="mobile-gateway__field-label">
                    {t('remoteDevices.mobileGateway.lanPortLabel', { defaultValue: '局域网端口' })}
                  </span>
                  <NumberInput
                    size="sm"
                    value={draftLanPort}
                    min={0}
                    max={65535}
                    onValueChange={(val) => {
                      setDraftLanPort(Math.round(val));
                      setConfigDirty(true);
                    }}
                  />
                </label>
              </div>

              <label className="mobile-gateway__field">
                <span className="mobile-gateway__field-label">
                  {t('remoteDevices.mobileGateway.relayUrlLabel', { defaultValue: '可选中继地址 (Relay URL)' })}
                </span>
                <Input
                  size="sm"
                  value={draftRelayUrl}
                  placeholder="wss://relay.example.com/mobile/v1"
                  onChange={(e) => {
                    setDraftRelayUrl(e.target.value);
                    setConfigDirty(true);
                  }}
                />
              </label>

              <div className="mobile-gateway__config-footer">
                <span className="mobile-gateway__muted">
                  {t('remoteDevices.mobileGateway.configHint', {
                    defaultValue: '端口填 0 表示自动分配；留空 Relay URL 并保存可切回纯局域网模式。',
                  })}
                </span>
                <Button
                  size="sm"
                  variant={configDirty ? 'primary' : 'outline'}
                  loading={savingConfig}
                  disabled={!configDirty || savingConfig}
                  onClick={() => void handleSaveConfig()}
                >
                  {t('remoteDevices.mobileGateway.saveConfig', { defaultValue: '保存配置' })}
                </Button>
              </div>
            </div>

            <div className="mobile-gateway__devices-block" data-openbitfun-component="mobile-gateway-settings" data-openbitfun-part="devices">
              <div className="mobile-gateway__devices-header">
                <span className="mobile-gateway__devices-title">
                  {t('remoteDevices.mobileGateway.trustedDevicesTitle', {
                    count: status.trustedDevices.length,
                    defaultValue: `已配对手机 (${status.trustedDevices.length})`,
                  })}
                </span>
                {onlineDeviceCount > 0 && (
                  <Button
                    size="sm"
                    variant="outline"
                    tone="danger"
                    leadingIcon={<Unplug size={14} />}
                    loading={disconnectingAll}
                    disabled={disconnectingAll}
                    onClick={() => void handleDisconnectAll()}
                  >
                    {t('remoteDevices.mobileGateway.disconnectAll', { defaultValue: '断开全部' })}
                  </Button>
                )}
              </div>

              {status.trustedDevices.length === 0 ? (
                <ConfigEmptyState
                  icon={<Smartphone size={20} />}
                  description={t('remoteDevices.mobileGateway.noDevices', {
                    defaultValue: '暂无已配对手机，点击右上角「配对新手机（二维码）」即可使用 Flint 移动端扫码接入。',
                  })}
                />
              ) : (
                <div className="mobile-gateway__device-list">
                  {status.trustedDevices.map((device) => (
                    <div key={device.clientId} className="mobile-gateway__device-card">
                      <div className="mobile-gateway__device-main">
                        <div className="mobile-gateway__device-name-row">
                          <span className="mobile-gateway__device-name">{device.clientName}</span>
                          {renderDeviceTransportPill(device)}
                        </div>
                        <div className="mobile-gateway__device-meta">
                          <span title={device.clientId}>
                            {t('remoteDevices.mobileGateway.fingerprint', {
                              id: formatDeviceFingerprint(device.clientId),
                              defaultValue: `指纹 ${formatDeviceFingerprint(device.clientId)}`,
                            })}
                          </span>
                          <span>
                            {t('remoteDevices.mobileGateway.lastSeen', {
                              time: formatLastSeen(device.lastSeenAt),
                              defaultValue: `最近活跃：${formatLastSeen(device.lastSeenAt)}`,
                            })}
                          </span>
                        </div>
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        tone="danger"
                        leadingIcon={<ShieldOff size={14} />}
                        loading={revokingId === device.clientId}
                        disabled={revokingId !== null}
                        onClick={() => void handleRevokeDevice(device)}
                      >
                        {t('remoteDevices.mobileGateway.revokeDevice', { defaultValue: '移除信任' })}
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        ) : null}

        {legacyRows}
      </ConfigPageSection>

      <Dialog open={qrOpen} onOpenChange={handleQrOpenChange} size="sm">
        <DialogHeader>
          <DialogTitle>
            {t('remoteDevices.mobileGateway.qrDialogTitle', { defaultValue: '扫码配对新手机' })}
          </DialogTitle>
          <DialogClose />
        </DialogHeader>
        <DialogBody>
          <div className="mobile-gateway__qr-body" data-openbitfun-component="mobile-gateway-settings" data-openbitfun-part="qrModal">
            {newlyPairedDevice && (
              <div className="mobile-gateway__qr-paired-banner" role="status">
                <CheckCircle2 size={16} />
                <span>
                  {t('remoteDevices.mobileGateway.pairedBanner', {
                    name: newlyPairedDevice.clientName,
                    defaultValue: `配对成功！已信任并接入「${newlyPairedDevice.clientName}」`,
                  })}
                </span>
              </div>
            )}

            {qrLoading ? (
              <ConfigLoadingState
                label={t('remoteDevices.mobileGateway.qrGenerating', { defaultValue: '正在生成一次性加密配对二维码…' })}
                rows={3}
              />
            ) : qrError ? (
              <ConfigRetryState
                message={qrError}
                retryLabel={t('remoteDevices.actions.retry', { defaultValue: '重试' })}
                onRetry={() => void generatePairingQr(true)}
              />
            ) : qrResult ? (
              <>
                <div
                  className={[
                    'mobile-gateway__qr-frame',
                    qrExpired && 'mobile-gateway__qr-frame--expired',
                  ].filter(Boolean).join(' ')}
                >
                  {qrImageSrc ? (
                    <img
                      className="mobile-gateway__qr-image"
                      src={qrImageSrc}
                      alt={t('remoteDevices.mobileGateway.qrImageAlt', { defaultValue: 'Flint 手机配对二维码' })}
                    />
                  ) : (
                    <span className="mobile-gateway__muted">
                      {t('remoteDevices.mobileGateway.qrRenderUnavailable', { defaultValue: '二维码图像不可用，请复制下方配对链接' })}
                    </span>
                  )}
                </div>

                <div
                  className={[
                    'mobile-gateway__qr-countdown',
                    qrExpired && 'mobile-gateway__qr-countdown--expired',
                  ].filter(Boolean).join(' ')}
                >
                  <Clock size={14} />
                  <span>
                    {qrExpired
                      ? t('remoteDevices.mobileGateway.qrExpired', { defaultValue: '二维码已过期，请点击刷新重新生成' })
                      : t('remoteDevices.mobileGateway.qrCountdown', {
                          time: formatCountdownSeconds(remainingSecs),
                          defaultValue: `有效期剩余 ${formatCountdownSeconds(remainingSecs)}`,
                        })}
                  </span>
                </div>

                <div className="mobile-gateway__qr-uri-box">
                  <span className="mobile-gateway__qr-uri-text" title={qrResult.qrUri}>
                    {qrResult.qrUri}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    leadingIcon={copiedUri ? <Check size={14} /> : <Copy size={14} />}
                    onClick={() => void handleCopyUri()}
                  >
                    {copiedUri
                      ? t('remoteDevices.mobileGateway.copied', { defaultValue: '已复制' })
                      : t('remoteDevices.mobileGateway.copyUri', { defaultValue: '复制链接' })}
                  </Button>
                </div>

                <div className="mobile-gateway__qr-endpoints">
                  <span>
                    {t('remoteDevices.mobileGateway.qrHint', {
                      defaultValue: '打开 Flint 手机端「扫码配对」扫描此码，或粘贴上方 flint://pair/v1 链接。',
                    })}
                  </span>
                  {qrResult.lanUrls.length > 0 && (
                    <span>
                      LAN: {qrResult.lanUrls[0]}
                      {qrResult.lanUrls.length > 1 ? ` (+${qrResult.lanUrls.length - 1})` : ''}
                    </span>
                  )}
                  {qrResult.relayUrl && (
                    <span>Relay: {qrResult.relayUrl}</span>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button
            size="sm"
            variant="outline"
            leadingIcon={<RefreshCw size={14} />}
            loading={qrLoading}
            disabled={qrLoading}
            onClick={() => void generatePairingQr(true)}
          >
            {t('remoteDevices.mobileGateway.refreshQr', { defaultValue: '刷新二维码' })}
          </Button>
          <Button size="sm" variant="primary" onClick={() => handleQrOpenChange(false)}>
            {t('remoteDevices.actions.close', { defaultValue: '完成' })}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
};

export default MobileGatewaySection;
