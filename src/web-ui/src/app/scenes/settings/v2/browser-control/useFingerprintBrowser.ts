import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FINGERPRINT_BROWSER_PROGRESS_EVENT,
  fingerprintBrowserAPI,
  type BrowserEngineKind,
  type FingerprintBrowserDownloadProgress,
  type FingerprintBrowserStatus,
  type LaunchMode,
} from '@/infrastructure/api/service-api/FingerprintBrowserAPI';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { createLogger } from '@/shared/utils/logger';

const log = createLogger('useFingerprintBrowser');

export function formatKernelBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

/** Headless controller for fingerprint browser kernel, multi-profile lifecycle, and mirror/timeout config. */
export function useFingerprintBrowser(onStatusChanged?: () => void) {
  const [status, setStatus] = useState<FingerprintBrowserStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<FingerprintBrowserDownloadProgress | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const localPathRef = useRef('');
  const refreshSeq = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshSeq.current += 1;
    };
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current;
    if (mountedRef.current) {
      setLoading(true);
      setError(null);
    }
    try {
      const next = await fingerprintBrowserAPI.getStatus();
      if (!mountedRef.current || seq !== refreshSeq.current) return;
      setStatus(next);
      if (next.customExecutablePath && !localPathRef.current) {
        localPathRef.current = next.customExecutablePath;
      }
    } catch (err) {
      if (!mountedRef.current || seq !== refreshSeq.current) return;
      log.error('fingerprint_browser_get_status failed', err);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && seq === refreshSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let active = true;
    const hasDesktopHost = typeof window !== 'undefined' && ('__TAURI__' in window || '__FLINT_DESKTOP_HOST__' in window);
    if (!hasDesktopHost) return undefined;

    void import('@/infrastructure/desktop-host')
      .then(({ listenDesktopEvent }) =>
        listenDesktopEvent<FingerprintBrowserDownloadProgress>(FINGERPRINT_BROWSER_PROGRESS_EVENT, payload => {
          if (active) setProgress(payload);
        }),
      )
      .then(fn => { if (active) unlisten = fn; else fn(); })
      .catch(err => log.warn('Failed to attach fingerprint progress listener', err));

    return () => { active = false; unlisten?.(); };
  }, []);

  const runAction = useCallback(async (fn: () => Promise<FingerprintBrowserStatus | void>) => {
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      const next = await fn();
      if (next) setStatus(next);
      onStatusChanged?.();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  }, [onStatusChanged]);

  const install = useCallback((mirrorPrefix?: string) => runAction(async () => {
    const next = await fingerprintBrowserAPI.install(mirrorPrefix?.trim() || undefined);
    setProgress(null);
    return next;
  }), [runAction]);

  const uninstall = useCallback(async () => {
    const confirmed = await confirmDanger(
      'Uninstall browser kernel?',
      'This removes the downloaded fingerprint browser kernel from this device.',
    );
    if (!confirmed) return false;
    return runAction(async () => {
      localPathRef.current = '';
      return fingerprintBrowserAPI.uninstall(true);
    });
  }, [runAction]);

  const importLocal = useCallback((path: string) => runAction(async () => {
    if (!path.trim()) return;
    localPathRef.current = path.trim();
    return fingerprintBrowserAPI.importLocal(path.trim());
  }), [runAction]);

  const updateSettings = useCallback((patch: Parameters<typeof fingerprintBrowserAPI.updateSettings>[0]) =>
    runAction(() => fingerprintBrowserAPI.updateSettings(patch)), [runAction]);

  const switchEngine = useCallback((engine: BrowserEngineKind) =>
    runAction(() => fingerprintBrowserAPI.updateSettings({ engine })), [runAction]);

  const setDefaultProfile = useCallback((profileId: string) =>
    runAction(() => fingerprintBrowserAPI.setDefaultProfile(profileId)), [runAction]);

  const createProfile = useCallback((input: {
    name: string; seed?: number; brand: string; platform: string; timezone?: string; proxyServer?: string;
  }) => runAction(async () => {
    await fingerprintBrowserAPI.upsertProfile(input);
    await refresh();
  }), [refresh, runAction]);

  const launchProfile = useCallback((profileId: string, mode: LaunchMode) => runAction(async () => {
    const instance = await fingerprintBrowserAPI.launchProfile({ profileId, mode, headed: mode === 'login' });
    await refresh();
    const endpoint = instance.cdpUrl || instance.bidiUrl;
    if (endpoint && mountedRef.current) setInfo(endpoint);
  }), [refresh, runAction]);

  const stopProfile = useCallback((profileId: string) => runAction(async () => {
    await fingerprintBrowserAPI.stopProfile(profileId);
    await refresh();
  }), [refresh, runAction]);

  const deleteProfile = useCallback(async (profileId: string, profileName?: string) => {
    const confirmed = await confirmDanger(
      `Delete profile "${profileName || profileId}"?`,
      'This will permanently delete this browser profile and its cookies/storage.',
    );
    if (!confirmed) return false;
    return runAction(() => fingerprintBrowserAPI.deleteProfile(profileId, true));
  }, [runAction]);

  const openRuntimeDir = useCallback(async () => {
    try {
      await fingerprintBrowserAPI.openRuntimeDir();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const isInstalling = Boolean(
    status?.installing || (busy && progress !== null && progress.phase !== 'completed' && progress.phase !== 'error'),
  );
  const percent = progress?.percent != null ? Math.min(100, Math.max(0, Math.round(progress.percent))) : 0;
  const configuredEngine: BrowserEngineKind = status?.configuredEngine ?? status?.engine ?? 'camoufox';
  const effectiveEngine: BrowserEngineKind = status?.engine ?? configuredEngine;
  const fallbackActive = configuredEngine === 'camoufox' && effectiveEngine === 'chromium';

  return {
    status,
    loading,
    busy,
    error,
    info,
    progress,
    isInstalling,
    percent,
    configuredEngine,
    effectiveEngine,
    fallbackActive,
    refresh,
    install,
    uninstall,
    importLocal,
    updateSettings,
    switchEngine,
    setDefaultProfile,
    createProfile,
    launchProfile,
    stopProfile,
    deleteProfile,
    openRuntimeDir,
  };
}

export type FingerprintBrowserController = ReturnType<typeof useFingerprintBrowser>;
