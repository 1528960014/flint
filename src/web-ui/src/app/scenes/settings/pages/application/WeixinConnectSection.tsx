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
  Select,
  StatusPill,
  Switch,
} from '@openbitfun/ui';
import {
  CheckCircle2,
  MessageCircle,
  QrCode,
  RefreshCw,
  Unplug,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { buildSafeQrSvgDataUri } from '@/infrastructure/api/service-api/MobileGatewayAPI';
import { globalAPI, type WorkspaceInfo } from '@/infrastructure/api/service-api/GlobalAPI';
import {
  remoteConnectAPI,
  type WeixinQrPollStatus,
  type WeixinStatus,
} from '@/infrastructure/api/service-api/RemoteConnectAPI';
import { setWeixinStatusSnapshot } from '@/infrastructure/services/weixinStatusStore';
import {
  ConfigEmptyState,
  ConfigLoadingState,
  ConfigMessage,
  ConfigPageRow,
  ConfigPageSection,
  ConfigRetryState,
} from '@/infrastructure/config/components/common';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import './WeixinConnectSection.scss';

const log = createLogger('WeixinConnectSection');

const DEFAULT_ASSISTANT_OPTION_VALUE = '__default__';
const POLL_RETRY_DELAY_MS = 1200;

export function resolveWeixinQrImageSrc(
  qrSvg: string | null | undefined,
  qrImageUrl: string | null | undefined,
): string | null {
  if (qrSvg) {
    const safeSvg = buildSafeQrSvgDataUri(qrSvg);
    if (safeSvg) {
      return safeSvg;
    }
  }
  const trimmed = qrImageUrl?.trim();
  if (!trimmed) {
    return null;
  }
  if (
    trimmed.startsWith('data:image/') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://')
  ) {
    return trimmed;
  }
  return null;
}

export interface WeixinConnectSectionProps {
  pollRetryDelayMs?: number;
}

export const WeixinConnectSection: React.FC<WeixinConnectSectionProps> = ({
  pollRetryDelayMs = POLL_RETRY_DELAY_MS,
}) => {
  const { t } = useTranslation('settings');
  const notification = useNotification();

  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [status, setStatus] = useState<WeixinStatus | null>(null);
  const [assistants, setAssistants] = useState<WorkspaceInfo[]>([]);
  const [savingConfig, setSavingConfig] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const [qrOpen, setQrOpen] = useState(false);
  const [qrLoading, setQrLoading] = useState(false);
  const [qrSessionKey, setQrSessionKey] = useState<string | null>(null);
  const [qrImageUrl, setQrImageUrl] = useState<string | null>(null);
  const [qrSvg, setQrSvg] = useState<string | null>(null);
  const [qrPollStatus, setQrPollStatus] = useState<WeixinQrPollStatus>('wait');
  const [qrStatusText, setQrStatusText] = useState('');
  const [qrError, setQrError] = useState<string | null>(null);
  const [verifyCode, setVerifyCode] = useState('');
  const [submittingVerify, setSubmittingVerify] = useState(false);

  const mountedRef = useRef(true);
  const pollRunIdRef = useRef(0);
  const pollTimerRef = useRef<number | null>(null);
  const disconnectConfirmOpenRef = useRef(false);
  const loadDataRef = useRef<(isManual?: boolean) => Promise<void>>(async () => {});

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pollRunIdRef.current += 1;
      clearPollTimer();
    };
  }, [clearPollTimer]);

  const loadData = useCallback(async (isManual = false) => {
    if (isManual) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setLoadFailed(false);
    try {
      const [wxStatus, assistantList] = await Promise.all([
        remoteConnectAPI.weixinStatus(),
        globalAPI.getAssistantWorkspaces().catch(() => [] as WorkspaceInfo[]),
      ]);
      if (!mountedRef.current) return;
      setStatus(wxStatus);
      setWeixinStatusSnapshot(wxStatus);
      setAssistants(Array.isArray(assistantList) ? assistantList : []);
    } catch (error) {
      log.warn('Failed to load Weixin status', error);
      if (!mountedRef.current) return;
      if (isManual) {
        notification.error(
          error instanceof Error ? error.message : t('remoteDevices.weixin.loadFailed'),
        );
      } else {
        setLoadFailed(true);
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [notification, t]);

  useEffect(() => {
    loadDataRef.current = loadData;
  }, [loadData]);

  useEffect(() => {
    void loadDataRef.current(false);
    const unlisten = remoteConnectAPI.onWeixinStatusChanged((next) => {
      if (!mountedRef.current) return;
      setStatus(next);
      setWeixinStatusSnapshot(next);
    });
    return () => {
      unlisten();
    };
  }, []);

  const runPollLoop = useCallback(
    async (
      sessionKey: string,
      runId: number,
      initialVerifyCode?: string,
      onFirstPollSettled?: () => void,
    ) => {
      let pendingVerify = initialVerifyCode;
      let firstSettled = false;
      const settleFirst = () => {
        if (!firstSettled) {
          firstSettled = true;
          onFirstPollSettled?.();
        }
      };
      while (mountedRef.current && pollRunIdRef.current === runId) {
        try {
          const poll = await remoteConnectAPI.weixinQrPoll(sessionKey, pendingVerify ?? null);
          pendingVerify = undefined;
          settleFirst();
          if (!mountedRef.current || pollRunIdRef.current !== runId) {
            return;
          }
          setQrPollStatus(poll.status);
          if (poll.status === 'wait') {
            setQrStatusText(t('remoteDevices.weixin.qrStateWait'));
            setQrError(null);
          } else if (poll.status === 'scanned') {
            setQrStatusText(t('remoteDevices.weixin.qrStateScanned'));
            setQrError(null);
          } else if (poll.status === 'expired') {
            const hasRefreshedQr = Boolean(poll.qr_image_url || poll.qr_svg);
            if (poll.qr_image_url) {
              setQrImageUrl(poll.qr_image_url);
            }
            if (poll.qr_svg !== undefined) {
              setQrSvg(poll.qr_svg ?? null);
            }
            setQrError(null);
            if (hasRefreshedQr) {
              setQrStatusText(t('remoteDevices.weixin.qrStateRefreshed'));
            } else {
              setQrStatusText(t('remoteDevices.weixin.qrFailed'));
              return;
            }
          } else if (poll.status === 'need_verify_code') {
            setQrStatusText(t('remoteDevices.weixin.qrStateNeedVerify'));
            setQrError(null);
            return;
          } else if (poll.status === 'confirmed') {
            setQrStatusText(t('remoteDevices.weixin.qrStateConfirmed'));
            setQrError(null);
            notification.success(t('remoteDevices.weixin.connectedToast'));
            setQrOpen(false);
            setQrSessionKey(null);
            await loadData(true);
            return;
          } else {
            setQrError(poll.message || t('remoteDevices.weixin.qrFailed'));
            return;
          }
        } catch (error) {
          settleFirst();
          if (!mountedRef.current || pollRunIdRef.current !== runId) {
            return;
          }
          log.warn('Weixin QR poll failed', error);
          setQrError(error instanceof Error ? error.message : t('remoteDevices.weixin.qrFailed'));
          return;
        }
        await new Promise<void>((resolve) => {
          clearPollTimer();
          pollTimerRef.current = window.setTimeout(() => {
            pollTimerRef.current = null;
            resolve();
          }, pollRetryDelayMs);
        });
      }
      settleFirst();
    },
    [clearPollTimer, loadData, notification, pollRetryDelayMs, t],
  );

  const startQrLogin = useCallback(async () => {
    clearPollTimer();
    const runId = ++pollRunIdRef.current;
    setQrOpen(true);
    setQrLoading(true);
    setQrError(null);
    setQrSessionKey(null);
    setQrImageUrl(null);
    setQrSvg(null);
    setVerifyCode('');
    setQrPollStatus('wait');
    setQrStatusText(t('remoteDevices.weixin.qrGenerating'));

    try {
      const started = await remoteConnectAPI.weixinQrStart();
      if (!mountedRef.current || pollRunIdRef.current !== runId) {
        return;
      }
      setQrSessionKey(started.session_key);
      setQrImageUrl(started.qr_image_url);
      setQrSvg(started.qr_svg ?? null);
      setQrStatusText(t('remoteDevices.weixin.qrStateWait'));
      setQrLoading(false);
      void runPollLoop(started.session_key, runId);
    } catch (error) {
      if (!mountedRef.current || pollRunIdRef.current !== runId) {
        return;
      }
      log.error('weixinQrStart failed', error);
      setQrLoading(false);
      setQrError(error instanceof Error ? error.message : t('remoteDevices.weixin.qrFailed'));
    }
  }, [clearPollTimer, runPollLoop, t]);

  const handleQrDialogOpenChange = useCallback(
    (open: boolean) => {
      setQrOpen(open);
      if (!open) {
        pollRunIdRef.current += 1;
        clearPollTimer();
        setQrSessionKey(null);
        setSubmittingVerify(false);
      }
    },
    [clearPollTimer],
  );

  const handleSubmitVerifyCode = useCallback(async () => {
    const trimmed = verifyCode.trim();
    if (!trimmed || !qrSessionKey) return;
    clearPollTimer();
    const runId = ++pollRunIdRef.current;
    setSubmittingVerify(true);
    try {
      await runPollLoop(qrSessionKey, runId, trimmed, () => {
        if (mountedRef.current && pollRunIdRef.current === runId) {
          setSubmittingVerify(false);
        }
      });
    } finally {
      if (mountedRef.current && pollRunIdRef.current === runId) {
        setSubmittingVerify(false);
      }
    }
  }, [clearPollTimer, qrSessionKey, runPollLoop, verifyCode]);

  const handleAssistantChange = useCallback(
    async (value: string | number | (string | number)[]) => {
      const picked = String(Array.isArray(value) ? value[0] : value);
      const nextAssistantId = picked === DEFAULT_ASSISTANT_OPTION_VALUE ? null : picked;
      setSavingConfig(true);
      try {
        const updated = await remoteConnectAPI.weixinUpdateConfig({
          default_assistant_id: nextAssistantId,
        });
        if (!mountedRef.current) return;
        setStatus(updated);
        setWeixinStatusSnapshot(updated);
        notification.success(t('remoteDevices.weixin.configSaved'));
      } catch (error) {
        log.error('Failed to update Weixin assistant', error);
        notification.error(
          error instanceof Error ? error.message : t('remoteDevices.weixin.configSaveFailed'),
        );
      } finally {
        if (mountedRef.current) {
          setSavingConfig(false);
        }
      }
    },
    [notification, t],
  );

  const handleProactiveToggle = useCallback(
    async (enabled: boolean) => {
      setSavingConfig(true);
      try {
        const updated = await remoteConnectAPI.weixinUpdateConfig({
          proactive_push_enabled: enabled,
        });
        if (!mountedRef.current) return;
        setStatus(updated);
        setWeixinStatusSnapshot(updated);
        notification.success(t('remoteDevices.weixin.configSaved'));
      } catch (error) {
        log.error('Failed to toggle Weixin proactive push', error);
        notification.error(
          error instanceof Error ? error.message : t('remoteDevices.weixin.configSaveFailed'),
        );
      } finally {
        if (mountedRef.current) {
          setSavingConfig(false);
        }
      }
    },
    [notification, t],
  );

  const handleAutoFollowToggle = useCallback(
    async (enabled: boolean) => {
      setSavingConfig(true);
      try {
        const updated = await remoteConnectAPI.weixinUpdateConfig({
          auto_follow_new_session: enabled,
        });
        if (!mountedRef.current) return;
        setStatus(updated);
        setWeixinStatusSnapshot(updated);
        notification.success(t('remoteDevices.weixin.configSaved'));
      } catch (error) {
        log.error('Failed to toggle Weixin auto-follow new session', error);
        notification.error(
          error instanceof Error ? error.message : t('remoteDevices.weixin.configSaveFailed'),
        );
      } finally {
        if (mountedRef.current) {
          setSavingConfig(false);
        }
      }
    },
    [notification, t],
  );

  const handleDisconnect = useCallback(async () => {
    if (disconnectConfirmOpenRef.current || disconnecting) return;
    disconnectConfirmOpenRef.current = true;
    let confirmed = false;
    try {
      confirmed = await confirmDanger(
        t('remoteDevices.weixin.disconnectTitle'),
        t('remoteDevices.weixin.disconnectConfirm'),
      );
    } finally {
      disconnectConfirmOpenRef.current = false;
    }
    if (!confirmed || !mountedRef.current) return;
    setDisconnecting(true);
    try {
      const next = await remoteConnectAPI.weixinStop(true);
      if (!mountedRef.current) return;
      setStatus(next);
      setWeixinStatusSnapshot(next);
      notification.success(t('remoteDevices.weixin.disconnectedToast'));
    } catch (error) {
      log.error('Failed to disconnect Weixin', error);
      notification.error(
        error instanceof Error ? error.message : t('remoteDevices.weixin.disconnectFailed'),
      );
    } finally {
      if (mountedRef.current) {
        setDisconnecting(false);
      }
    }
  }, [disconnecting, notification, t]);

  const assistantOptions = useMemo(() => {
    const items = [
      {
        value: DEFAULT_ASSISTANT_OPTION_VALUE,
        label: t('remoteDevices.weixin.defaultAssistantOption'),
      },
    ];
    for (const ws of assistants) {
      const id = ws.assistantId || ws.id;
      if (!id) continue;
      items.push({
        value: id,
        label: ws.name || id,
      });
    }
    return items;
  }, [assistants, t]);

  const selectedAssistantValue = status?.default_assistant_id ?? DEFAULT_ASSISTANT_OPTION_VALUE;
  const qrSrc = resolveWeixinQrImageSrc(qrSvg, qrImageUrl);
  const isLinked = Boolean(status?.has_credentials);

  const statusPill = useMemo(() => {
    if (!status || !status.has_credentials) {
      return <StatusPill tone="neutral">{t('remoteDevices.weixin.badgeDisconnected')}</StatusPill>;
    }
    if (status.requires_login) {
      return <StatusPill tone="warning">{t('remoteDevices.weixin.badgeRelogin')}</StatusPill>;
    }
    if (status.connected) {
      return (
        <StatusPill tone="success">
          <CheckCircle2 size={12} className="weixin-connect__pill-icon" />
          {t('remoteDevices.weixin.badgeConnected')}
        </StatusPill>
      );
    }
    return <StatusPill tone="neutral">{t('remoteDevices.weixin.badgeStandby')}</StatusPill>;
  }, [status, t]);

  return (
    <>
      <ConfigPageSection
        title={t('remoteDevices.weixin.title')}
        description={t('remoteDevices.weixin.description')}
        extra={(
          <div className="weixin-connect__header-actions">
            {statusPill}
            <Button
              size="sm"
              variant="outline"
              leadingIcon={<RefreshCw size={14} />}
              loading={refreshing}
              disabled={loading}
              onClick={() => void loadData(true)}
            >
              {t('remoteDevices.actions.refresh')}
            </Button>
            {isLinked && status?.requires_login ? (
              <Button
                size="sm"
                variant="primary"
                leadingIcon={<QrCode size={14} />}
                onClick={() => void startQrLogin()}
              >
                {t('remoteDevices.weixin.rescan')}
              </Button>
            ) : isLinked ? (
              <Button
                size="sm"
                variant="outline"
                tone="danger"
                leadingIcon={<Unplug size={14} />}
                loading={disconnecting}
                onClick={() => void handleDisconnect()}
              >
                {t('remoteDevices.weixin.disconnect')}
              </Button>
            ) : null}
          </div>
        )}
      >
        {loading ? (
          <ConfigLoadingState label={t('remoteDevices.weixin.loading')} rows={2} />
        ) : loadFailed ? (
          <ConfigRetryState
            message={t('remoteDevices.weixin.loadFailed')}
            retryLabel={t('remoteDevices.actions.retry')}
            onRetry={() => void loadData(false)}
          />
        ) : !isLinked ? (
          <ConfigEmptyState
            icon={<MessageCircle size={20} />}
            description={t('remoteDevices.weixin.emptyDesc')}
            actions={(
              <Button
                size="sm"
                variant="primary"
                leadingIcon={<QrCode size={14} />}
                onClick={() => void startQrLogin()}
              >
                {t('remoteDevices.weixin.scanConnect')}
              </Button>
            )}
          />
        ) : (
          <>
            {status?.last_error && (
              <div className="weixin-connect__message-wrap">
                <ConfigMessage message={{ type: 'warning', text: status.last_error }} />
              </div>
            )}

            <ConfigPageRow
              label={t('remoteDevices.weixin.connectionStatusLabel')}
              description={
                status?.owner_bound
                  ? t('remoteDevices.weixin.ownerBoundDesc', {
                      peer: status.owner_peer_hint ?? '***',
                    })
                  : t('remoteDevices.weixin.awaitingOwnerDesc')
              }
              align="center"
            >
              <div className="weixin-connect__row-controls">
                {statusPill}
                {status?.requires_login && (
                  <Button
                    size="sm"
                    variant="primary"
                    leadingIcon={<QrCode size={14} />}
                    onClick={() => void startQrLogin()}
                  >
                    {t('remoteDevices.weixin.rescan')}
                  </Button>
                )}
              </div>
            </ConfigPageRow>

            <ConfigPageRow
              label={t('remoteDevices.weixin.activeSessionLabel')}
              description={t('remoteDevices.weixin.activeSessionDesc')}
              align="center"
            >
              <div className="weixin-connect__row-controls" data-testid="weixin-active-session-value">
                {status?.active_session_id && status?.active_session_title ? (
                  <StatusPill tone="success" title={status.active_session_title}>
                    {status.active_session_title}
                  </StatusPill>
                ) : (
                  <StatusPill tone="neutral">
                    {t('remoteDevices.weixin.activeSessionUnbound')}
                  </StatusPill>
                )}
              </div>
            </ConfigPageRow>

            <ConfigPageRow
              label={t('remoteDevices.weixin.assistantLabel')}
              description={t('remoteDevices.weixin.assistantDesc')}
              align="center"
            >
              <div className="weixin-connect__assistant-select">
                <Select
                  size="sm"
                  value={selectedAssistantValue}
                  disabled={savingConfig}
                  options={assistantOptions}
                  onValueChange={(val) => void handleAssistantChange(val)}
                />
              </div>
            </ConfigPageRow>

            <ConfigPageRow
              label={t('remoteDevices.weixin.autoFollowLabel')}
              description={t('remoteDevices.weixin.autoFollowDesc')}
              align="center"
            >
              <Switch
                checked={Boolean(status?.auto_follow_new_session)}
                disabled={savingConfig}
                aria-label={t('remoteDevices.weixin.autoFollowLabel')}
                onChange={(e) => void handleAutoFollowToggle(e.target.checked)}
              />
            </ConfigPageRow>

            <ConfigPageRow
              label={t('remoteDevices.weixin.proactivePushLabel')}
              description={t('remoteDevices.weixin.proactivePushDesc')}
              align="center"
            >
              <Switch
                checked={Boolean(status?.proactive_push_enabled)}
                disabled={savingConfig}
                aria-label={t('remoteDevices.weixin.proactivePushLabel')}
                onChange={(e) => void handleProactiveToggle(e.target.checked)}
              />
            </ConfigPageRow>

            <ConfigPageRow
              label={t('remoteDevices.weixin.quotaLabel')}
              description={t('remoteDevices.weixin.quotaRefreshHint')}
              align="center"
            >
              <div className="weixin-connect__quota-box">
                <StatusPill tone={status?.quota_exhausted ? 'warning' : 'success'}>
                  {t('remoteDevices.weixin.quotaRemainingPill', {
                    remaining: status?.quota_remaining ?? 0,
                    max: status?.quota_max ?? 9,
                  })}
                </StatusPill>
                {(status?.pending_outbound_count ?? 0) > 0 && (
                  <StatusPill tone="neutral">
                    {t('remoteDevices.weixin.pendingOutboundPill', {
                      count: status?.pending_outbound_count ?? 0,
                    })}
                  </StatusPill>
                )}
              </div>
            </ConfigPageRow>
          </>
        )}
      </ConfigPageSection>

      <Dialog open={qrOpen} onOpenChange={handleQrDialogOpenChange} size="sm">
        <DialogHeader>
          <DialogTitle>{t('remoteDevices.weixin.qrDialogTitle')}</DialogTitle>
          <DialogClose />
        </DialogHeader>
        <DialogBody>
          <div className="weixin-connect__qr-body">
            {qrError ? (
              <ConfigMessage message={{ type: 'error', text: qrError }} />
            ) : qrLoading ? (
              <ConfigLoadingState label={t('remoteDevices.weixin.qrGenerating')} rows={2} />
            ) : (
              <>
                {qrSrc ? (
                  <div className="weixin-connect__qr-frame">
                    <img
                      className="weixin-connect__qr-image"
                      src={qrSrc}
                      alt={t('remoteDevices.weixin.qrImageAlt')}
                    />
                  </div>
                ) : (
                  <ConfigMessage
                    message={{ type: 'warning', text: t('remoteDevices.weixin.qrUnavailable') }}
                  />
                )}
                <div className="weixin-connect__qr-status">{qrStatusText}</div>
                {qrPollStatus === 'need_verify_code' && (
                  <div className="weixin-connect__verify-row">
                    <Input
                      size="sm"
                      value={verifyCode}
                      placeholder={t('remoteDevices.weixin.verifyPlaceholder')}
                      onChange={(e) => setVerifyCode(e.target.value)}
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      loading={submittingVerify}
                      disabled={!verifyCode.trim()}
                      onClick={() => void handleSubmitVerifyCode()}
                    >
                      {t('remoteDevices.weixin.verifySubmit')}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button
            size="sm"
            variant="outline"
            leadingIcon={<RefreshCw size={14} />}
            disabled={qrLoading}
            onClick={() => void startQrLogin()}
          >
            {t('remoteDevices.weixin.refreshQr')}
          </Button>
          <Button size="sm" variant="outline" onClick={() => handleQrDialogOpenChange(false)}>
            {t('remoteDevices.actions.cancel')}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
};

export default WeixinConnectSection;
