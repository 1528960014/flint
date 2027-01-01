import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { systemAPI } from '@/infrastructure/api/service-api/SystemAPI';
import { useComputerUseEnabled } from '@/infrastructure/config/hooks/useComputerUseEnabled';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { usePeerDeviceModeOptional } from '@/infrastructure/peer-device/peerDeviceContextState';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { createLogger } from '@/shared/utils/logger';

const log = createLogger('useBrowserControl');
const BROWSER_CONNECT_TIMEOUT_MS = 135_000;
export const CHROME_DEBUG_URL = 'chrome://inspect/#remote-debugging';
export const EDGE_DEBUG_URL = 'edge://inspect/#remote-debugging';

export interface SlipwingBrowserConnectionStatus {
  status: string;
  connected: boolean;
  routeSaved: boolean;
  routeForgotten?: boolean;
  connectionReleased?: boolean;
  disconnectNote?: string;
  tabs: number | null;
  cdpUrl: string | null;
  chromeInstalled: boolean;
  chromeRunning: boolean;
  remoteDebuggingReady: boolean;
  edgeInstalled?: boolean;
  edgeRunning?: boolean;
  edgeRemoteDebuggingReady?: boolean;
  connectedBrowser?: string | null;
  error: string | null;
}

export interface SlipwingStatusPayload {
  supported: boolean;
  bundled: boolean;
  bundleVersion: string | null;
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
}

interface ComputerUseStatusPayload {
  computerUseEnabled: boolean;
  platformNote: string | null;
  slipwing?: SlipwingStatusPayload | null;
}

function isPeerUnsupportedError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /is local-only and cannot run on peer|is not supported on CLI peer host/i.test(msg);
}

function formatError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return 'Operation failed';
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown; cause?: unknown };
    const m = typeof parsed.message === 'string' ? parsed.message.trim() : '';
    const c = typeof parsed.cause === 'string' ? parsed.cause.trim() : '';
    if (m && c) return `${m}: ${c}`;
    if (m || c) return m || c;
  } catch {
    // Plain-text error
  }
  return trimmed;
}

/** Headless controller for Slipwing browser attachment and Computer Use settings. */
export function useBrowserControl() {
  const isDesktop = isDesktopRuntime();
  const peerDevice = usePeerDeviceModeOptional();
  const peerModeActive = peerDevice?.peerMode.active === true;
  const renderedPeerDeviceId = peerDevice?.peerMode.active ? peerDevice.peerMode.deviceId : null;
  const { computerUseEnabled, setComputerUseEnabled } = useComputerUseEnabled();

  const [peerUnsupported, setPeerUnsupported] = useState(false);
  const [statusLoading, setStatusLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [connectPending, setConnectPending] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [inlineInfo, setInlineInfo] = useState<string | null>(null);
  const [slipwing, setSlipwing] = useState<SlipwingStatusPayload | null>(null);
  const [platform, setPlatform] = useState('');
  const refreshSeq = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshSeq.current += 1;
    };
  }, []);

  const refresh = useCallback(async (options?: { preserveError?: boolean }) => {
    if (!isDesktop) return;
    const seq = ++refreshSeq.current;
    if (mountedRef.current) {
      setStatusLoading(true);
      if (!options?.preserveError) {
        setInlineError(null);
      }
    }
    try {
      const res = await api.invoke<ComputerUseStatusPayload>('computer_use_get_status');
      if (!mountedRef.current || seq !== refreshSeq.current) return;
      setPeerUnsupported(false);
      setComputerUseEnabled(res.computerUseEnabled);
      setSlipwing(res.slipwing ?? null);
    } catch (error) {
      if (!mountedRef.current || seq !== refreshSeq.current) return;
      if (isPeerUnsupportedError(error)) {
        setPeerUnsupported(true);
      } else {
        log.error('computer_use_get_status failed', error);
        setInlineError(formatError(error));
      }
    } finally {
      if (mountedRef.current && seq === refreshSeq.current) setStatusLoading(false);
    }
  }, [isDesktop, setComputerUseEnabled]);

  useEffect(() => {
    void configManager.getConfig<boolean>('ai.computer_use_enabled').then(val => {
      if (!isDesktop) setComputerUseEnabled(val ?? false);
    }).catch(() => undefined);
  }, [isDesktop, setComputerUseEnabled]);

  useEffect(() => {
    if (!isDesktop) return;
    setPeerUnsupported(false);
    void refresh();
    void systemAPI.getSystemInfo().then(info => setPlatform(info.platform || '')).catch(() => undefined);
  }, [isDesktop, peerModeActive, renderedPeerDeviceId, refresh]);

  const setDesktopEnabled = useCallback(async (checked: boolean) => {
    setBusy(true);
    setInlineError(null);
    setComputerUseEnabled(checked);
    try {
      await configManager.setConfig('ai.computer_use_enabled', checked);
      if (isDesktop) {
        try {
          setSlipwing(await api.invoke<SlipwingStatusPayload>('slipwing_sync_runtime', { request: { restart: false } }));
        } catch (syncError) {
          log.warn('slipwing_sync_runtime failed after toggle', syncError);
        }
      }
      const { globalEventBus } = await import('@/infrastructure/event-bus');
      globalEventBus.emit('mode:config:updated');
      await refresh();
    } catch (error) {
      setComputerUseEnabled(!checked);
      setInlineError(formatError(error));
      throw error;
    } finally {
      setBusy(false);
    }
  }, [isDesktop, refresh, setComputerUseEnabled]);

  const setDefaultBrowser = useCallback(async (browser: string) => {
    setBusy(true);
    setInlineError(null);
    setInlineInfo(null);
    try {
      const next = await api.invoke<SlipwingStatusPayload>('slipwing_set_default_browser', { request: { browser } });
      setSlipwing(next);
    } catch (error) {
      setInlineError(formatError(error));
      await refresh({ preserveError: true });
      throw error;
    } finally {
      setBusy(false);
    }
  }, [refresh]);

  const setDefaultMode = useCallback(async (mode: string) => {
    setBusy(true);
    setInlineError(null);
    try {
      const next = await api.invoke<SlipwingStatusPayload>('slipwing_set_default_mode', { request: { mode } });
      setSlipwing(next);
    } catch (error) {
      setInlineError(formatError(error));
      throw error;
    } finally {
      setBusy(false);
    }
  }, []);

  const setShareWithAcp = useCallback(async (checked: boolean) => {
    setBusy(true);
    setInlineError(null);
    try {
      await configManager.setConfig('ai.slipwing_share_with_acp', checked);
      const next = await api.invoke<SlipwingStatusPayload>('slipwing_sync_runtime', { request: { restart: false } });
      setSlipwing(next);
    } catch (error) {
      setInlineError(formatError(error));
      throw error;
    } finally {
      setBusy(false);
    }
  }, []);

  const syncRuntime = useCallback(async (restart: boolean) => {
    setBusy(true);
    setInlineError(null);
    try {
      const next = await api.invoke<SlipwingStatusPayload>('slipwing_sync_runtime', { request: { restart } });
      setSlipwing(next);
      if (next.error) setInlineError(next.error);
    } catch (error) {
      setInlineError(formatError(error));
    } finally {
      setBusy(false);
    }
  }, []);

  const connectBrowser = useCallback(async () => {
    const edge = slipwing?.defaultBrowser === 'edge';
    setBusy(true);
    setConnectPending(true);
    setInlineError(null);
    setInlineInfo(null);
    try {
      const next = await api.invoke<SlipwingStatusPayload>(
        'slipwing_browser_connect',
        { request: { browser: edge ? 'edge' : 'chrome', setAsDefault: false } },
        { timeout: BROWSER_CONNECT_TIMEOUT_MS, retries: 0 },
      );
      setSlipwing(next);
    } catch (error) {
      setInlineError(formatError(error));
      await refresh({ preserveError: true });
    } finally {
      setConnectPending(false);
      setBusy(false);
    }
  }, [refresh, slipwing?.defaultBrowser]);

  const disconnectBrowser = useCallback(async () => {
    setBusy(true);
    setInlineError(null);
    setInlineInfo(null);
    try {
      const next = await api.invoke<SlipwingStatusPayload>('slipwing_browser_disconnect');
      if (!mountedRef.current) return;
      setSlipwing(next);
      if (next.browserConnection?.connected) {
        setInlineError(next.browserConnection.error || 'Browser is still connected after disconnect request.');
      } else if (next.browserConnection?.disconnectNote) {
        setInlineInfo(next.browserConnection.disconnectNote);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setInlineError(formatError(error));
      await refresh({ preserveError: true });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [refresh]);

  const openSlipwingDataDir = useCallback(async () => {
    try {
      await api.invoke<string>('slipwing_open_data_dir');
    } catch (error) {
      setInlineError(formatError(error));
    }
  }, []);

  return {
    isDesktop,
    peerModeActive,
    peerUnsupported,
    computerUseEnabled,
    slipwing,
    platform,
    statusLoading,
    busy,
    connectPending,
    inlineError,
    inlineInfo,
    setInlineInfo,
    refresh,
    setDesktopEnabled,
    setDefaultBrowser,
    setDefaultMode,
    setShareWithAcp,
    syncRuntime,
    connectBrowser,
    disconnectBrowser,
    openSlipwingDataDir,
  };
}
