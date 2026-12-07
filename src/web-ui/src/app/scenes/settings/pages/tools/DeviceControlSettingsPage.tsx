import '@/app/scenes/settings/pages/shared/RuntimeSettings.scss';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { systemAPI } from '@/infrastructure/api/service-api/SystemAPI';
import {
  ConfigLoadingState,
  ConfigMessage,
  ConfigPageRow,
  ConfigPageSection,
  ConfigRefreshButton,
  ConfigRetryState,
} from '@/infrastructure/config/components/common';
import { useComputerUseEnabled } from '@/infrastructure/config/hooks/useComputerUseEnabled';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { usePeerDeviceModeOptional } from '@/infrastructure/peer-device/peerDeviceContextState';
import { notificationService } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import {
  Button,
  Disclosure,
  Icon,
  Select,
  StatusPill,
  Switch,
  type ComboboxOption,
} from '@openbitfun/ui';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SettingsPage } from '../shared/SettingsPage';
import BrowserLinkSettingsSection from './BrowserLinkSettingsSection';
import ExternalControlSection from './ExternalControlSection';
import FingerprintBrowserSection from './FingerprintBrowserSection';

const log = createLogger('DeviceControlSettingsPage');

const IS_TAURI_DESKTOP = typeof window !== 'undefined' && '__TAURI__' in window;

function isPeerUnsupportedControlError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /is local-only and cannot run on peer|is not supported on CLI peer host/i.test(message);
}

type SlipwingStatusPayload = {
  supported: boolean;
  engine: string;
  bundled: boolean;
  bundleVersion: string | null;
  nodeAvailable: boolean;
  nodeSupported: boolean;
  nodeVersion: string | null;
  running: boolean;
  status: string;
  toolCount: number;
  defaultMode: string;
  shareWithAcp: boolean;
  dataDir: string;
  error: string | null;
};

type ComputerUseStatusPayload = {
  computerUseEnabled: boolean;
  accessibilityGranted: boolean;
  screenCaptureGranted: boolean;
  platformNote: string | null;
  slipwing?: SlipwingStatusPayload | null;
};

const DeviceControlSettingsPage: React.FC = () => {
  const { t } = useTranslation('settings/runtime');

  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const hasLoadedPageDataRef = useRef(false);

  const { computerUseEnabled, setComputerUseEnabled } = useComputerUseEnabled();
  const peerDevice = usePeerDeviceModeOptional();
  const peerModeActive = peerDevice?.peerMode.active === true;

  const [peerControlUnsupported, setPeerControlUnsupported] = useState(false);
  const [computerUseBusy, setComputerUseBusy] = useState(false);
  const [computerUseStatusLoading, setComputerUseStatusLoading] = useState(false);
  const [computerUseStatusError, setComputerUseStatusError] = useState(false);
  const [slipwingStatus, setSlipwingStatus] = useState<SlipwingStatusPayload | null>(null);
  const [slipwingBusy, setSlipwingBusy] = useState(false);
  const [platform, setPlatform] = useState<string>('');

  const refreshComputerUseStatus = useCallback(async (): Promise<boolean> => {
    if (!IS_TAURI_DESKTOP) return false;
    setComputerUseStatusLoading(true);
    setComputerUseStatusError(false);
    try {
      const s = await api.invoke<ComputerUseStatusPayload>('computer_use_get_status');
      setPeerControlUnsupported(false);
      setComputerUseEnabled(s.computerUseEnabled);
      setSlipwingStatus(s.slipwing ?? null);
      return true;
    } catch (error) {
      if (isPeerUnsupportedControlError(error)) {
        setPeerControlUnsupported(true);
        setComputerUseStatusError(false);
        return false;
      }
      log.error('computer_use_get_status failed', error);
      setComputerUseStatusError(true);
      return false;
    } finally {
      setComputerUseStatusLoading(false);
    }
  }, [setComputerUseEnabled]);

  const renderedPeerDeviceId = peerDevice?.peerMode.active
    ? peerDevice.peerMode.deviceId
    : null;

  const handleComputerUseEnabledChange = async (checked: boolean) => {
    setComputerUseBusy(true);
    setComputerUseEnabled(checked);
    try {
      await configManager.setConfig('ai.computer_use_enabled', checked);
      if (IS_TAURI_DESKTOP) {
        try {
          const nextSlipwing = await api.invoke<SlipwingStatusPayload>('slipwing_sync_runtime', {
            request: { restart: false },
          });
          setSlipwingStatus(nextSlipwing);
        } catch (syncError) {
          log.warn('slipwing_sync_runtime after toggle failed', syncError);
        }
      }
      const { globalEventBus } = await import('@/infrastructure/event-bus');
      globalEventBus.emit('mode:config:updated');
      notificationService.success(t('messages.saveSuccess'), { duration: 2000 });
      await refreshComputerUseStatus();
    } catch (error) {
      log.error('Failed to save computer_use_enabled', error);
      notificationService.error(t('messages.saveFailed'));
      setComputerUseEnabled(!checked);
    } finally {
      setComputerUseBusy(false);
    }
  };

  const handleSlipwingSync = async (restart: boolean) => {
    setSlipwingBusy(true);
    try {
      const nextSlipwing = await api.invoke<SlipwingStatusPayload>('slipwing_sync_runtime', {
        request: { restart },
      });
      setSlipwingStatus(nextSlipwing);
      if (nextSlipwing.error) {
        notificationService.error(nextSlipwing.error);
      } else {
        notificationService.success(t('computerUse.slipwing.syncSuccess'), { duration: 2000 });
      }
    } catch (error) {
      log.error('slipwing_sync_runtime failed', error);
      notificationService.error(t('computerUse.slipwing.syncFailed'));
    } finally {
      setSlipwingBusy(false);
    }
  };

  const handleSlipwingDefaultModeChange = async (value: string | number) => {
    const mode = String(value || 'background');
    if (slipwingStatus?.defaultMode === mode) return;
    setSlipwingBusy(true);
    try {
      const nextSlipwing = await api.invoke<SlipwingStatusPayload>('slipwing_set_default_mode', {
        request: { mode },
      });
      setSlipwingStatus(nextSlipwing);
      notificationService.success(t('messages.saveSuccess'), { duration: 2000 });
    } catch (error) {
      log.error('slipwing_set_default_mode failed', error);
      notificationService.error(t('messages.saveFailed'));
    } finally {
      setSlipwingBusy(false);
    }
  };

  const handleSlipwingShareWithAcpChange = async (checked: boolean) => {
    setSlipwingBusy(true);
    try {
      await configManager.setConfig('ai.slipwing_share_with_acp', checked);
      const nextSlipwing = await api.invoke<SlipwingStatusPayload>('slipwing_sync_runtime', {
        request: { restart: false },
      });
      setSlipwingStatus(nextSlipwing);
      notificationService.success(t('messages.saveSuccess'), { duration: 2000 });
    } catch (error) {
      log.error('Failed to update slipwing_share_with_acp', error);
      notificationService.error(t('messages.saveFailed'));
    } finally {
      setSlipwingBusy(false);
    }
  };

  const handleSlipwingOpenDataDir = async () => {
    try {
      await api.invoke<string>('slipwing_open_data_dir');
    } catch (error) {
      log.error('slipwing_open_data_dir failed', error);
      notificationService.error(t('messages.updateFailed'));
    }
  };

  const isSlipwingActive = Boolean(slipwingStatus?.supported);

  const slipwingModeOptions: ComboboxOption[] = [
    { value: 'background', label: t('computerUse.slipwing.modes.background') },
    { value: 'watch', label: t('computerUse.slipwing.modes.watch') },
    { value: 'record', label: t('computerUse.slipwing.modes.record') },
    { value: 'direct', label: t('computerUse.slipwing.modes.direct') },
  ];

  const slipwingStatusTone: 'success' | 'warning' | 'neutral' = !slipwingStatus
    ? 'neutral'
    : !slipwingStatus.bundled || !slipwingStatus.nodeSupported || slipwingStatus.status === 'error'
      ? 'warning'
      : slipwingStatus.running
        ? 'success'
        : 'neutral';

  const slipwingStatusLabel = !slipwingStatus
    ? t('loading.text')
    : !slipwingStatus.bundled
      ? t('computerUse.slipwing.statusMissingBundle')
      : !slipwingStatus.nodeSupported
        ? t('computerUse.slipwing.statusMissingNode')
        : slipwingStatus.running
          ? t('computerUse.slipwing.statusRunning')
          : slipwingStatus.status === 'starting'
            ? t('computerUse.slipwing.statusStarting')
            : slipwingStatus.status === 'error'
              ? t('computerUse.slipwing.statusError')
              : t('computerUse.slipwing.statusStopped');

  const slipwingStatusDesc = !slipwingStatus
    ? undefined
    : !slipwingStatus.bundled
      ? t('computerUse.slipwing.statusMissingBundleDesc')
      : !slipwingStatus.nodeSupported
        ? (slipwingStatus.nodeVersion
            ? t('computerUse.slipwing.statusMissingNodeDesc', { node: slipwingStatus.nodeVersion })
            : t('computerUse.slipwing.statusMissingNodeNotFound'))
        : slipwingStatus.error
          ? slipwingStatus.error
          : t('computerUse.slipwing.statusSummary', {
              version: slipwingStatus.bundleVersion || '0.4.0',
              tools: slipwingStatus.toolCount,
              node: slipwingStatus.nodeVersion || '22+',
            });

  const computerUsePlatformMessage = platform === 'windows' && computerUseEnabled && isSlipwingActive
    ? t('computerUse.platformNotes.windowsSlipwing')
    : null;

  const loadPageData = useCallback(async () => {
    const isInitialLoad = !hasLoadedPageDataRef.current;
    if (isInitialLoad) { setIsLoading(true); setLoadError(false); }
    try {
      const computerUseCfg = await configManager.getConfig<boolean>('ai.computer_use_enabled');
      if (!IS_TAURI_DESKTOP) {
        setComputerUseEnabled(computerUseCfg ?? false);
      }
      hasLoadedPageDataRef.current = true;
    } catch (error) {
      log.error('Failed to load settings page data', { error });
      if (isInitialLoad) setLoadError(true);
    } finally {
      if (isInitialLoad) setIsLoading(false);
    }
  }, [setComputerUseEnabled]);

  useEffect(() => {
    void loadPageData();
  }, [loadPageData]);

  useEffect(() => {
    if (!IS_TAURI_DESKTOP) return;
    setPeerControlUnsupported(false);
    void refreshComputerUseStatus();
    void systemAPI.getSystemInfo()
      .then(info => setPlatform(info.platform || ''))
      .catch(error => log.warn('getSystemInfo failed', error));
  }, [peerModeActive, renderedPeerDeviceId, refreshComputerUseStatus]);

  return (
    <SettingsPage pageId="tools.desktop-control" className="openbitfun-runtime-settings" data-openbitfun-component="runtime-settings" data-openbitfun-part="root" data-openbitfun-view="browser-desktop-control">
      <BrowserLinkSettingsSection />
      {IS_TAURI_DESKTOP && !peerModeActive && (
        <FingerprintBrowserSection onStatusChanged={() => void refreshComputerUseStatus()} />
      )}
      {loadError ? (
        <ConfigRetryState message={t('loading.failed')} retryLabel={t('loading.retry')} onRetry={() => void loadPageData()} />
      ) : isLoading ? (
        <ConfigLoadingState label={t('loading.text')} />
      ) : (
        <ConfigPageSection
          title={t('computerUse.sectionTitle')}
          extra={IS_TAURI_DESKTOP && !peerControlUnsupported ? (
            <ConfigRefreshButton
              tooltip={t('computerUse.refreshStatus')}
              loading={computerUseStatusLoading}
              disabled={computerUseBusy}
              onClick={() => void refreshComputerUseStatus()}
            />
          ) : undefined}
        >
          {IS_TAURI_DESKTOP && !peerControlUnsupported ? (
            <>
              <ConfigMessage
                message={computerUseStatusError
                  ? { type: 'error', text: t('computerUse.statusLoadFailed') }
                  : null}
              />
              <ConfigPageRow label={t('computerUse.enable')} description={t('computerUse.enableDesc')} align="center">
                <div className="openbitfun-runtime-settings__row-control" data-openbitfun-component="runtime-settings" data-openbitfun-part="control">
                  <Switch
                    checked={computerUseEnabled}
                    onChange={(e) => handleComputerUseEnabledChange(e.target.checked)}
                    disabled={computerUseBusy || computerUseStatusLoading || computerUseStatusError}
                  />
                </div>
              </ConfigPageRow>
              {computerUseEnabled && slipwingStatus?.supported && isSlipwingActive && (
                <>
                  <ConfigPageRow
                    label={t('computerUse.slipwing.defaultMode')}
                    description={t('computerUse.slipwing.defaultModeDesc')}
                    align="center"
                  >
                    <div className="openbitfun-runtime-settings__row-control" data-openbitfun-component="runtime-settings" data-openbitfun-part="control">
                      <Select
                        value={slipwingStatus.defaultMode || 'background'}
                        options={slipwingModeOptions}
                        size="sm"
                        disabled={computerUseBusy || slipwingBusy || computerUseStatusLoading}
                        onValueChange={(value) => void handleSlipwingDefaultModeChange(value)}
                      />
                    </div>
                  </ConfigPageRow>
                  <ConfigPageRow
                    label={t('computerUse.slipwing.shareWithAcp')}
                    description={t('computerUse.slipwing.shareWithAcpDesc')}
                    align="center"
                  >
                    <div className="openbitfun-runtime-settings__row-control" data-openbitfun-component="runtime-settings" data-openbitfun-part="control">
                      <Switch
                        checked={slipwingStatus.shareWithAcp}
                        onChange={(e) => void handleSlipwingShareWithAcpChange(e.target.checked)}
                        disabled={computerUseBusy || slipwingBusy || computerUseStatusLoading}
                      />
                    </div>
                  </ConfigPageRow>
                  <ConfigPageRow
                    label={t('computerUse.slipwing.status')}
                    description={slipwingStatusDesc}
                    align="center"
                    className="openbitfun-runtime-settings__status-row"
                  >
                    <div
                      className="openbitfun-runtime-settings__status-actions"
                      data-openbitfun-component="runtime-settings"
                      data-openbitfun-part="control"
                    >
                      <StatusPill tone={slipwingStatusTone} role="status" title={slipwingStatus.dataDir}>
                        {slipwingStatusLabel}
                      </StatusPill>
                      <Button
                        className="openbitfun-runtime-settings__row-action-btn"
                        size="sm"
                        variant="outline"
                        disabled={computerUseBusy || slipwingBusy}
                        onClick={() => void handleSlipwingOpenDataDir()}
                      >
                        {t('computerUse.slipwing.openDataDir')}
                      </Button>
                      <Button
                        className="openbitfun-runtime-settings__row-action-btn"
                        size="sm"
                        variant="outline"
                        disabled={computerUseBusy || slipwingBusy || computerUseStatusLoading || !slipwingStatus.bundled || !slipwingStatus.nodeSupported}
                        onClick={() => void handleSlipwingSync(slipwingStatus.running)}
                      >
                        {slipwingStatus.running ? t('computerUse.slipwing.restart') : t('computerUse.slipwing.start')}
                      </Button>
                    </div>
                  </ConfigPageRow>
                </>
              )}
              {computerUsePlatformMessage && (
                <div
                  className="openbitfun-runtime-settings__platform-note"
                  data-openbitfun-component="runtime-settings"
                  data-openbitfun-part="platformNote"
                  role="note"
                >
                  <Icon
                    aria-hidden="true"
                    className="openbitfun-runtime-settings__platform-note-icon"
                    name="info"
                    size="sm"
                  />
                  <p className="openbitfun-runtime-settings__platform-note-copy">
                    <strong>{t('computerUse.platformNote')}: </strong>
                    {computerUsePlatformMessage}
                  </p>
                </div>
              )}
            </>
          ) : peerControlUnsupported ? (
            <ConfigPageRow
              label={t('computerUse.peerUnsupported')}
              description=""
              align="center"
            >
              <span />
            </ConfigPageRow>
          ) : (
            <ConfigPageRow label={t('computerUse.desktopOnly')}>
              {null}
            </ConfigPageRow>
          )}
        </ConfigPageSection>
      )}
      {IS_TAURI_DESKTOP && !peerModeActive && (
        <Disclosure summary="高级：本地对外控制 HTTP API 与令牌签发">
          <ExternalControlSection />
        </Disclosure>
      )}
    </SettingsPage>
  );
};

export default DeviceControlSettingsPage;
