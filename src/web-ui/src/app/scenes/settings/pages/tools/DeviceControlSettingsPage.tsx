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
import { isDesktopRuntime } from '@/infrastructure/runtime';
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
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SettingsPageProps } from '../../settingsTypes';
import { SettingsPage } from '../shared/SettingsPage';
import BrowserLinkSettingsSection from './BrowserLinkSettingsSection';
import ExternalControlSection from './ExternalControlSection';
import FingerprintBrowserSection from './FingerprintBrowserSection';

const log = createLogger('DeviceControlSettingsPage');

function isPeerUnsupportedControlError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /is local-only and cannot run on peer|is not supported on CLI peer host/i.test(message);
}

function formatSlipwingError(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown; cause?: unknown };
    const message = typeof parsed.message === 'string' ? parsed.message.trim() : '';
    const cause = typeof parsed.cause === 'string' ? parsed.cause.trim() : '';
    if (message && cause) return `${message}: ${cause}`;
    if (message) return message;
    if (cause) return cause;
  } catch {
    // Plain-text error from host/IPC.
  }
  return trimmed;
}

type SlipwingBrowserConnectionStatus = {
  status: 'connected' | 'stale' | 'disconnected' | string;
  connected: boolean;
  routeSaved: boolean;
  routeForgotten?: boolean;
  connectionReleased?: boolean;
  disconnectNote?: string;
  session: string | null;
  cdpUrl: string | null;
  bidiUrl?: string | null;
  tabs: number | null;
  chromeInstalled: boolean;
  chromeRunning: boolean;
  remoteDebuggingReady: boolean;
  edgeInstalled?: boolean;
  edgeRunning?: boolean;
  edgeRemoteDebuggingReady?: boolean;
  connectedBrowser?: string | null;
  error: string | null;
};

type SlipwingStatusPayload = {
  supported: boolean;
  engine: string;
  bundled: boolean;
  bundleVersion: string | null;
  nodeAvailable: boolean;
  nodeSupported: boolean;
  nodeVersion: string | null;
  nodeSource?: 'bundled' | 'system' | null;
  running: boolean;
  status: string;
  toolCount: number;
  defaultMode: string;
  defaultBrowser?: string;
  shareWithAcp: boolean;
  dataDir: string;
  error: string | null;
  browserConnection?: SlipwingBrowserConnectionStatus | null;
};

const CHROME_REMOTE_DEBUGGING_URL = 'chrome://inspect/#remote-debugging';
const EDGE_REMOTE_DEBUGGING_URL = 'edge://inspect/#remote-debugging';
// End-to-end ceiling: the daemon bounds the approval operation, then Electron
// has time to return its result over stdio before the renderer stops waiting.
const BROWSER_CONNECT_TIMEOUT_MS = 135_000;

type ComputerUseStatusPayload = {
  computerUseEnabled: boolean;
  accessibilityGranted: boolean;
  screenCaptureGranted: boolean;
  platformNote: string | null;
  slipwing?: SlipwingStatusPayload | null;
};

function DeviceControlSettingsPage({ embedded = false }: Partial<SettingsPageProps> & { embedded?: boolean }) {
  const { t } = useTranslation('settings/runtime');
  const isDesktop = isDesktopRuntime();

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
  const [browserConnectBusy, setBrowserConnectBusy] = useState(false);
  const [browserConnectPending, setBrowserConnectPending] = useState(false);
  const [browserConnectError, setBrowserConnectError] = useState<string | null>(null);
  const [platform, setPlatform] = useState<string>('');

  const refreshComputerUseStatus = useCallback(async (): Promise<boolean> => {
    if (!isDesktop) return false;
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
  }, [isDesktop, setComputerUseEnabled]);

  const renderedPeerDeviceId = peerDevice?.peerMode.active
    ? peerDevice.peerMode.deviceId
    : null;

  const handleComputerUseEnabledChange = async (checked: boolean) => {
    setComputerUseBusy(true);
    setComputerUseEnabled(checked);
    try {
      await configManager.setConfig('ai.computer_use_enabled', checked);
      if (isDesktop) {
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
      // Applying the runtime preference can fail after the config was saved.
      // Preserve the host's diagnostic and leave the control available to retry.
      notificationService.error(formatSlipwingError(error, t('messages.saveFailed')));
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

  const handleBrowserConnect = async () => {
    const edgeTarget = slipwingStatus?.defaultBrowser === 'edge';
    setBrowserConnectBusy(true);
    setBrowserConnectPending(true);
    setBrowserConnectError(null);
    try {
      const nextSlipwing = await api.invoke<SlipwingStatusPayload>(
        'slipwing_browser_connect',
        { request: { browser: edgeTarget ? 'edge' : 'chrome', setAsDefault: false } },
        { timeout: BROWSER_CONNECT_TIMEOUT_MS, retries: 0 },
      );
      setSlipwingStatus(nextSlipwing);
      notificationService.success(t(edgeTarget ? 'computerUse.slipwing.browserConnectSuccessEdge' : 'computerUse.slipwing.browserConnectSuccess'), { duration: 2500 });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? '');
      log.error('slipwing_browser_connect failed', error);
      setBrowserConnectError(message || t(edgeTarget ? 'computerUse.slipwing.browserConnectFailedEdge' : 'computerUse.slipwing.browserConnectFailed'));
      notificationService.error(t(edgeTarget ? 'computerUse.slipwing.browserConnectFailedEdge' : 'computerUse.slipwing.browserConnectFailed'));
      await refreshComputerUseStatus();
    } finally {
      setBrowserConnectPending(false);
      setBrowserConnectBusy(false);
    }
  };

  const handleBrowserDisconnect = async () => {
    // The disconnect receipt no longer knows which browser the route served;
    // remember it from the status the switch was showing.
    const wasEdge = slipwingStatus?.defaultBrowser === 'edge'
      || slipwingStatus?.browserConnection?.connectedBrowser === 'edge';
    setBrowserConnectBusy(true);
    setBrowserConnectError(null);
    try {
      const nextSlipwing = await api.invoke<SlipwingStatusPayload>('slipwing_browser_disconnect');
      setSlipwingStatus(nextSlipwing);
      const receipt = nextSlipwing.browserConnection;
      if (receipt?.routeSaved || receipt?.connected || receipt?.routeForgotten === false) {
        throw new Error(receipt.error || t('computerUse.slipwing.browserDisconnectFailed'));
      }
      if (receipt?.connectionReleased === true) {
        notificationService.success(t(wasEdge ? 'computerUse.slipwing.browserDisconnectSuccessEdge' : 'computerUse.slipwing.browserDisconnectSuccess'), { duration: 2500 });
      } else if (receipt?.routeForgotten) {
        // The bundled CLI removes its saved route; it does not detach Chrome.
        // Older hosts have neither receipt field: update status, don't claim release.
        notificationService.info(receipt.disconnectNote || t('messages.saveSuccess'), { duration: 4000 });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? '');
      log.error('slipwing_browser_disconnect failed', error);
      setBrowserConnectError(message || t('computerUse.slipwing.browserDisconnectFailed'));
      notificationService.error(t('computerUse.slipwing.browserDisconnectFailed'));
      // A legacy CLI can forget the route without releasing the CDP session.
      // Re-read the route rather than leaving the switch at its previous state.
      await refreshComputerUseStatus();
    } finally {
      setBrowserConnectBusy(false);
    }
  };

  const handleBrowserConnectToggle = async (checked: boolean) => {
    if (checked) {
      await handleBrowserConnect();
    } else {
      await handleBrowserDisconnect();
    }
  };

  const handleSlipwingDefaultBrowserChange = async (value: string | number) => {
    const browser = String(value || 'clean');
    if ((slipwingStatus?.defaultBrowser || 'clean') === browser) return;
    setBrowserConnectBusy(true);
    setBrowserConnectError(null);
    try {
      const nextSlipwing = await api.invoke<SlipwingStatusPayload>('slipwing_set_default_browser', {
        request: { browser },
      });
      setSlipwingStatus(nextSlipwing);
      if (browser === 'chrome' && !nextSlipwing.browserConnection?.connected) {
        notificationService.info(t('computerUse.slipwing.browserSwitchChromeHint'), { duration: 4000 });
      } else if (browser === 'edge' && !nextSlipwing.browserConnection?.connected) {
        notificationService.info(t('computerUse.slipwing.browserSwitchEdgeHint'), { duration: 4000 });
      } else {
        notificationService.success(t('messages.saveSuccess'), { duration: 2000 });
      }
    } catch (error) {
      const message = formatSlipwingError(error, t('messages.saveFailed'));
      log.error('slipwing_set_default_browser failed', error);
      setBrowserConnectError(message);
      notificationService.error(message);
      await refreshComputerUseStatus();
    } finally {
      setBrowserConnectBusy(false);
    }
  };

  const handleCopyDebugUrl = async () => {
    const url = slipwingStatus?.defaultBrowser === 'edge' ? EDGE_REMOTE_DEBUGGING_URL : CHROME_REMOTE_DEBUGGING_URL;
    try {
      await navigator.clipboard.writeText(url);
      notificationService.success(t(slipwingStatus?.defaultBrowser === 'edge' ? 'computerUse.slipwing.browserEdgeDebugUrlCopied' : 'computerUse.slipwing.browserDebugUrlCopied'), { duration: 3500 });
    } catch {
      notificationService.info(url, { duration: 4000 });
    }
  };

  const isSlipwingActive = Boolean(slipwingStatus?.supported);
  const edgeTarget = slipwingStatus?.defaultBrowser === 'edge';

  const slipwingBrowserOptions: ComboboxOption[] = [
    { value: 'clean', label: t('computerUse.slipwing.browsers.clean') },
    { value: 'chrome', label: t('computerUse.slipwing.browsers.chrome') },
    { value: 'edge', label: t('computerUse.slipwing.browsers.edge') },
    { value: 'space', label: t('computerUse.slipwing.browsers.space') },
  ];

  const browserConnection = slipwingStatus?.browserConnection ?? null;
  const browserConnected = Boolean(browserConnection?.connected);
  const browserStatusTone: 'success' | 'warning' | 'neutral' = browserConnectPending
    ? 'warning'
    : browserConnected
      ? 'success'
      : browserConnection?.status === 'stale'
        ? 'warning'
        : 'neutral';

  const browserStatusLabel = browserConnectPending
    ? t('computerUse.slipwing.browserStatusConnecting')
    : browserConnected
      ? browserConnection?.tabs != null
        ? t('computerUse.slipwing.browserStatusConnectedTabs', { tabs: browserConnection.tabs })
        : t('computerUse.slipwing.browserStatusConnected')
      : browserConnection?.status === 'stale'
        ? t('computerUse.slipwing.browserStatusStale')
        : t('computerUse.slipwing.browserStatusDisconnected');

  const browserBlockerMessage: { type: 'warning'; text: string } | null = !computerUseEnabled
    ? { type: 'warning', text: t('computerUse.slipwing.browserBlockerDesktopControlOff') }
    : !slipwingStatus?.bundled
      ? { type: 'warning', text: t('computerUse.slipwing.browserBlockerMissingBundle') }
      : !slipwingStatus?.nodeSupported
        ? {
            type: 'warning',
            text: slipwingStatus?.nodeVersion
              ? t('computerUse.slipwing.browserBlockerNodeTooOld', { node: slipwingStatus.nodeVersion })
              : t('computerUse.slipwing.browserBlockerNodeMissing'),
          }
        : null;

  const browserStatusDesc = !computerUseEnabled
    ? t('computerUse.slipwing.browserRequiresDesktopControl')
    : browserConnectPending
      ? t(edgeTarget ? 'computerUse.slipwing.browserConnectWaitingEdge' : 'computerUse.slipwing.browserConnectWaiting')
      : browserConnected
        ? browserConnection?.connectedBrowser === 'wisp'
          ? browserConnection?.tabs != null
            ? t('computerUse.slipwing.browserConnectedWispDesc', { tabs: browserConnection.tabs })
            : t('computerUse.slipwing.browserConnectedWispSimpleDesc')
          : browserConnection?.connectedBrowser === 'edge'
            ? slipwingStatus?.defaultBrowser === 'chrome'
              ? t('computerUse.slipwing.browserConnectedEdgeMismatchDesc')
              : browserConnection?.tabs != null
                ? t('computerUse.slipwing.browserConnectedEdgeDesc', { tabs: browserConnection.tabs })
                : t('computerUse.slipwing.browserConnectedEdgeSimpleDesc')
            : browserConnection?.connectedBrowser === 'chrome' && edgeTarget
              ? t('computerUse.slipwing.browserConnectedChromeMismatchDesc')
              : browserConnection?.cdpUrl
                ? t('computerUse.slipwing.browserConnectedCdpDesc', { url: browserConnection.cdpUrl })
                : browserConnection?.tabs != null
                  ? t('computerUse.slipwing.browserConnectedDesc', { tabs: browserConnection.tabs })
                  : t('computerUse.slipwing.browserConnectedSimpleDesc')
        : browserConnection?.status === 'stale'
          ? browserConnection?.connectedBrowser === 'wisp'
            ? t('computerUse.slipwing.browserWispStaleDesc')
            : t(edgeTarget ? 'computerUse.slipwing.browserEdgeStaleDesc' : 'computerUse.slipwing.browserStaleDesc')
          : browserConnection && edgeTarget && browserConnection.edgeInstalled === false
            ? t('computerUse.slipwing.browserEdgeNotInstalledDesc')
            : browserConnection && edgeTarget && browserConnection.edgeRunning === false
              ? t('computerUse.slipwing.browserEdgeNotRunningDesc')
              : browserConnection && !edgeTarget && !browserConnection.chromeInstalled && browserConnection.edgeInstalled === true
                ? t('computerUse.slipwing.browserOnlyEdgeDetectedDesc')
                : browserConnection && !edgeTarget && !browserConnection.chromeInstalled
                  ? t('computerUse.slipwing.browserChromeNotInstalledDesc')
                  : browserConnection && !edgeTarget && !browserConnection.chromeRunning
                    ? t('computerUse.slipwing.browserChromeNotRunningDesc')
                    : edgeTarget
                      ? browserConnection?.edgeRemoteDebuggingReady
                        ? t('computerUse.slipwing.browserEdgeReadyToConnectDesc')
                        : t('computerUse.slipwing.browserEdgeNeedRemoteDebuggingDesc')
                      : browserConnection?.remoteDebuggingReady
                        ? t('computerUse.slipwing.browserReadyToConnectDesc')
                        : t('computerUse.slipwing.browserNeedRemoteDebuggingDesc');

  const browserControlsDisabled = Boolean(browserBlockerMessage)
    || computerUseBusy
    || slipwingBusy
    || browserConnectBusy
    || computerUseStatusLoading;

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
          : t(
              slipwingStatus.nodeSource === 'bundled'
                ? 'computerUse.slipwing.statusSummaryBundled'
                : 'computerUse.slipwing.statusSummary',
              {
                version: slipwingStatus.bundleVersion || '0.4.0',
                tools: slipwingStatus.toolCount,
                node: slipwingStatus.nodeVersion || '22+',
              },
            );

  const computerUsePlatformMessage = platform === 'windows' && computerUseEnabled && isSlipwingActive
    ? t('computerUse.platformNotes.windowsSlipwing')
    : null;

  const loadPageData = useCallback(async () => {
    const isInitialLoad = !hasLoadedPageDataRef.current;
    if (isInitialLoad) { setIsLoading(true); setLoadError(false); }
    try {
      const computerUseCfg = await configManager.getConfig<boolean>('ai.computer_use_enabled');
      if (!isDesktop) {
        setComputerUseEnabled(computerUseCfg ?? false);
      }
      hasLoadedPageDataRef.current = true;
    } catch (error) {
      log.error('Failed to load settings page data', { error });
      if (isInitialLoad) setLoadError(true);
    } finally {
      if (isInitialLoad) setIsLoading(false);
    }
  }, [isDesktop, setComputerUseEnabled]);

  useEffect(() => {
    void loadPageData();
  }, [loadPageData]);

  useEffect(() => {
    if (!isDesktop) return;
    setPeerControlUnsupported(false);
    void refreshComputerUseStatus();
    void systemAPI.getSystemInfo()
      .then(info => setPlatform(info.platform || ''))
      .catch(error => log.warn('getSystemInfo failed', error));
  }, [isDesktop, peerModeActive, renderedPeerDeviceId, refreshComputerUseStatus]);

  return (
    <SettingsPage pageId="tools.desktop-control" embedded={embedded} className="openbitfun-runtime-settings" data-openbitfun-component="runtime-settings" data-openbitfun-part="root" data-openbitfun-view="browser-desktop-control">
      <BrowserLinkSettingsSection />
      {isDesktop && !peerModeActive && (
        <FingerprintBrowserSection onStatusChanged={() => void refreshComputerUseStatus()} />
      )}
      {isDesktop && !peerModeActive && !peerControlUnsupported && isSlipwingActive && (
        <ConfigPageSection
          title={t('computerUse.slipwing.browserSectionTitle')}
          extra={
            <ConfigRefreshButton
              tooltip={t('computerUse.refreshStatus')}
              loading={computerUseStatusLoading}
              disabled={browserConnectBusy || computerUseBusy}
              onClick={() => void refreshComputerUseStatus()}
            />
          }
        >
          <ConfigMessage message={browserBlockerMessage} />
          <ConfigMessage
            message={
              browserConnectPending
                ? { type: 'info', text: t(edgeTarget ? 'computerUse.slipwing.browserConnectWaitingEdge' : 'computerUse.slipwing.browserConnectWaiting') }
                : browserConnectError
                  ? { type: 'error', text: browserConnectError }
                  : null
            }
          />
          <ConfigPageRow
            label={t('computerUse.slipwing.defaultBrowser')}
            description={t('computerUse.slipwing.defaultBrowserDesc')}
            align="center"
          >
            <div
              className="openbitfun-runtime-settings__row-control"
              data-openbitfun-component="runtime-settings"
              data-openbitfun-part="control"
              title={browserBlockerMessage?.text}
            >
              <Select
                aria-label={t('computerUse.slipwing.defaultBrowser')}
                value={slipwingStatus?.defaultBrowser || 'clean'}
                options={slipwingBrowserOptions}
                size="sm"
                disabled={browserControlsDisabled}
                onValueChange={(value) => void handleSlipwingDefaultBrowserChange(value)}
              />
            </div>
          </ConfigPageRow>
          <ConfigPageRow
            label={t(edgeTarget ? 'computerUse.slipwing.browserConnectToggleEdge' : 'computerUse.slipwing.browserConnectToggle')}
            description={t(edgeTarget ? 'computerUse.slipwing.browserConnectToggleDescEdge' : 'computerUse.slipwing.browserConnectToggleDesc')}
            align="center"
          >
            <div
              className="openbitfun-runtime-settings__row-control"
              data-openbitfun-component="runtime-settings"
              data-openbitfun-part="control"
              title={browserBlockerMessage?.text}
            >
              <Switch
                aria-label={t(edgeTarget ? 'computerUse.slipwing.browserConnectToggleEdge' : 'computerUse.slipwing.browserConnectToggle')}
                checked={browserConnected || browserConnectPending}
                onChange={(e) => void handleBrowserConnectToggle(e.target.checked)}
                disabled={browserControlsDisabled}
              />
            </div>
          </ConfigPageRow>
          <ConfigPageRow
            label={t('computerUse.slipwing.browserStatus')}
            description={browserStatusDesc}
            align="center"
            className="openbitfun-runtime-settings__status-row"
          >
            <div
              className="openbitfun-runtime-settings__status-actions"
              data-openbitfun-component="runtime-settings"
              data-openbitfun-part="control"
            >
              <StatusPill tone={browserStatusTone} role="status">
                {browserStatusLabel}
              </StatusPill>
              {browserConnection?.status === 'stale' && !browserConnectPending && (
                <Button
                  className="openbitfun-runtime-settings__row-action-btn"
                  size="sm"
                  variant="outline"
                  disabled={browserControlsDisabled}
                  onClick={() => void handleBrowserConnect()}
                >
                  {t('computerUse.slipwing.browserReconnect')}
                </Button>
              )}
              {!browserConnected && !browserConnectPending && (edgeTarget
                ? Boolean(browserConnection?.edgeInstalled) && !browserConnection?.edgeRemoteDebuggingReady
                : Boolean(browserConnection?.chromeInstalled) && !browserConnection?.remoteDebuggingReady) && (
                <Button
                  className="openbitfun-runtime-settings__row-action-btn"
                  size="sm"
                  variant="outline"
                  disabled={browserConnectBusy}
                  onClick={() => void handleCopyDebugUrl()}
                >
                  {t(edgeTarget ? 'computerUse.slipwing.browserCopyEdgeDebugUrl' : 'computerUse.slipwing.browserCopyDebugUrl')}
                </Button>
              )}
            </div>
          </ConfigPageRow>
        </ConfigPageSection>
      )}
      {loadError ? (
        <ConfigRetryState message={t('loading.failed')} retryLabel={t('loading.retry')} onRetry={() => void loadPageData()} />
      ) : isLoading ? (
        <ConfigLoadingState label={t('loading.text')} />
      ) : (
        <ConfigPageSection
          title={t('computerUse.sectionTitle')}
          extra={isDesktop && !peerControlUnsupported ? (
            <ConfigRefreshButton
              tooltip={t('computerUse.refreshStatus')}
              loading={computerUseStatusLoading}
              disabled={computerUseBusy}
              onClick={() => void refreshComputerUseStatus()}
            />
          ) : undefined}
        >
          {isDesktop && !peerControlUnsupported ? (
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
      {isDesktop && !peerModeActive && (
        <Disclosure summary="高级：本地对外控制 HTTP API 与令牌签发">
          <ExternalControlSection />
        </Disclosure>
      )}
    </SettingsPage>
  );
}

export default DeviceControlSettingsPage;
