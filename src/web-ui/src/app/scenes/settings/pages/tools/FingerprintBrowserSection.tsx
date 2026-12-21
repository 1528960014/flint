import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button,
  Disclosure,
  Input,
  Select,
  StatusPill,
  Switch,
  type ComboboxOption,
} from '@openbitfun/ui';
import {
  ConfigMessage,
  ConfigPageRow,
  ConfigPageSection,
  ConfigRefreshButton,
} from '@/infrastructure/config/components/common';
import {
  FINGERPRINT_BROWSER_PROGRESS_EVENT,
  fingerprintBrowserAPI,
  type BrowserEngineKind,
  type FingerprintBrowserDownloadProgress,
  type FingerprintBrowserStatus,
  type LaunchMode,
} from '@/infrastructure/api/service-api/FingerprintBrowserAPI';
import { useI18n } from '@/infrastructure/i18n';
import { notificationService } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';

const log = createLogger('FingerprintBrowserSection');

const BRAND_OPTIONS: ComboboxOption[] = [
  { value: 'Chrome', label: 'Chrome' },
  { value: 'Edge', label: 'Edge' },
  { value: 'Opera', label: 'Opera' },
  { value: 'Vivaldi', label: 'Vivaldi' },
];

const PLATFORM_OPTIONS: ComboboxOption[] = [
  { value: 'windows', label: 'Windows' },
  { value: 'macos', label: 'macOS' },
  { value: 'linux', label: 'Linux' },
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

export interface FingerprintBrowserSectionProps {
  onStatusChanged?: () => void;
}

export default function FingerprintBrowserSection({ onStatusChanged }: FingerprintBrowserSectionProps) {
  const { t } = useI18n('settings/runtime');

  const [status, setStatus] = useState<FingerprintBrowserStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<FingerprintBrowserDownloadProgress | null>(null);

  const [localPath, setLocalPath] = useState('');
  const [mirrorPrefix, setMirrorPrefix] = useState('');
  const [idleTimeout, setIdleTimeout] = useState('');

  // Quick new-profile form state
  const [newName, setNewName] = useState('');
  const [newSeed, setNewSeed] = useState('');
  const [newBrand, setNewBrand] = useState('Chrome');
  const [newPlatform, setNewPlatform] = useState('windows');
  const [newTimezone, setNewTimezone] = useState('');
  const [newProxy, setNewProxy] = useState('');

  const localPathRef = useRef('');
  localPathRef.current = localPath;

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await fingerprintBrowserAPI.getStatus();
      setStatus(next);
      setMirrorPrefix(next.downloadMirrorPrefix ?? '');
      setIdleTimeout(next.idleTimeoutSecs != null ? String(next.idleTimeoutSecs) : '');
      if (next.customExecutablePath && !localPathRef.current) {
        setLocalPath(next.customExecutablePath);
      }
    } catch (err) {
      log.error('fingerprint_browser_get_status failed', err);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const onStatusChangedRef = useRef(onStatusChanged);
  onStatusChangedRef.current = onStatusChanged;

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let active = true;
    const hasDesktopHost = typeof window !== 'undefined' && ('__TAURI__' in window || '__FLINT_DESKTOP_HOST__' in window);
    if (!hasDesktopHost) return undefined;

    void import('@/infrastructure/desktop-host')
      .then(({ listenDesktopEvent }) =>
        listenDesktopEvent<FingerprintBrowserDownloadProgress>(FINGERPRINT_BROWSER_PROGRESS_EVENT, payload => {
          if (!active) return;
          if (payload.phase === 'completed') {
            setProgress(null);
            setError(null);
            void refresh();
            onStatusChangedRef.current?.();
            return;
          }
          if (payload.phase === 'error') {
            setProgress(null);
            if (payload.message) {
              setError(payload.message);
            }
            void refresh();
            return;
          }
          setProgress(payload);
        }),
      )
      .then(fn => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(err => log.warn('Failed to attach fingerprint browser progress listener', err));

    return () => {
      active = false;
      unlisten?.();
    };
  }, [refresh]);

  const handleInstall = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await fingerprintBrowserAPI.install(mirrorPrefix.trim() || undefined);
      setStatus(next);
      setProgress(null);
      notificationService.success(t('fingerprintBrowser.installSuccess'), { duration: 2500 });
      onStatusChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('fingerprint_browser_install failed', err);
      setError(msg);
      notificationService.error(t('fingerprintBrowser.installFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleImportLocal = async () => {
    if (!localPath.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const next = await fingerprintBrowserAPI.importLocal(localPath.trim());
      setStatus(next);
      notificationService.success(t('fingerprintBrowser.importSuccess'), { duration: 2500 });
      onStatusChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('fingerprint_browser_import_local failed', err);
      setError(msg);
      notificationService.error(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleUninstall = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await fingerprintBrowserAPI.uninstall(true);
      setStatus(next);
      setLocalPath('');
      notificationService.success(t('fingerprintBrowser.uninstallSuccess'), { duration: 2000 });
      onStatusChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('fingerprint_browser_uninstall failed', err);
      setError(msg);
      notificationService.error(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEnabled = async (checked: boolean) => {
    setBusy(true);
    try {
      const next = await fingerprintBrowserAPI.updateSettings({ enabled: checked });
      setStatus(next);
      notificationService.success(t('messages.saveSuccess'), { duration: 1800 });
      onStatusChanged?.();
    } catch (err) {
      log.error('toggle fingerprint browser enabled failed', err);
      notificationService.error(t('messages.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleSlipwing = async (checked: boolean) => {
    setBusy(true);
    try {
      const next = await fingerprintBrowserAPI.updateSettings({ useWithSlipwing: checked });
      setStatus(next);
      notificationService.success(t('messages.saveSuccess'), { duration: 1800 });
      onStatusChanged?.();
    } catch (err) {
      log.error('toggle fingerprint browser slipwing failed', err);
      notificationService.error(t('messages.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveMirror = async () => {
    setBusy(true);
    try {
      const next = await fingerprintBrowserAPI.updateSettings({
        downloadMirrorPrefix: mirrorPrefix.trim() || null,
      });
      setStatus(next);
      notificationService.success(t('messages.saveSuccess'), { duration: 1800 });
    } catch (err) {
      log.error('save mirror failed', err);
      notificationService.error(t('messages.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleEngineChange = async (value: string | number) => {
    const engine = String(value) as BrowserEngineKind;
    const configured = status?.configuredEngine ?? status?.engine;
    if (!engine || engine === configured) return;
    setBusy(true);
    setError(null);
    try {
      const next = await fingerprintBrowserAPI.updateSettings({ engine });
      setStatus(next);
      setLocalPath(next.customExecutablePath ?? '');
      notificationService.success(t('fingerprintBrowser.engineSwitched'), { duration: 2000 });
      onStatusChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('switch fingerprint browser engine failed', err);
      setError(msg);
      notificationService.error(t('messages.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveIdleTimeout = async () => {
    setBusy(true);
    try {
      const parsed = Number.parseInt(idleTimeout.trim(), 10);
      const secs = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      const next = await fingerprintBrowserAPI.updateSettings({ idleTimeoutSecs: secs });
      setStatus(next);
      setIdleTimeout(String(next.idleTimeoutSecs ?? secs));
      notificationService.success(t('messages.saveSuccess'), { duration: 1800 });
    } catch (err) {
      log.error('save idle timeout failed', err);
      notificationService.error(t('messages.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleDefaultProfileChange = async (value: string | number) => {
    const profileId = String(value);
    if (!profileId || status?.defaultProfileId === profileId) return;
    setBusy(true);
    try {
      const next = await fingerprintBrowserAPI.setDefaultProfile(profileId);
      setStatus(next);
      notificationService.success(t('messages.saveSuccess'), { duration: 1800 });
      onStatusChanged?.();
    } catch (err) {
      log.error('set default profile failed', err);
      notificationService.error(t('messages.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateProfile = async () => {
    const trimmedName = newName.trim();
    if (!trimmedName) return;
    setBusy(true);
    try {
      const parsedSeed = newSeed.trim() ? Number.parseInt(newSeed.trim(), 10) : undefined;
      await fingerprintBrowserAPI.upsertProfile({
        name: trimmedName,
        seed: parsedSeed && Number.isFinite(parsedSeed) && parsedSeed > 0 ? parsedSeed : undefined,
        brand: newBrand,
        platform: newPlatform,
        timezone: newTimezone.trim() || undefined,
        proxyServer: newProxy.trim() || undefined,
      });
      setNewName('');
      setNewSeed('');
      setNewTimezone('');
      setNewProxy('');
      await refresh();
      notificationService.success(t('fingerprintBrowser.profileSaved'), { duration: 2000 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('upsert profile failed', err);
      notificationService.error(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleLaunchProfile = async (profileId: string, mode: LaunchMode) => {
    setBusy(true);
    try {
      const instance = await fingerprintBrowserAPI.launchProfile({
        profileId,
        mode,
        headed: mode === 'login',
      });
      await refresh();
      if (instance.cdpUrl) {
        notificationService.success(
          t('fingerprintBrowser.cdpLaunched', { url: instance.cdpUrl }),
          { duration: 3000 },
        );
      } else {
        notificationService.success(t('fingerprintBrowser.loginWindowLaunched'), { duration: 2500 });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('launch profile failed', err);
      notificationService.error(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleStopProfile = async (profileId: string) => {
    setBusy(true);
    try {
      await fingerprintBrowserAPI.stopProfile(profileId);
      await refresh();
      notificationService.success(t('fingerprintBrowser.profileStopped'), { duration: 1800 });
    } catch (err) {
      log.error('stop profile failed', err);
      notificationService.error(t('messages.updateFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteProfile = async (profileId: string) => {
    setBusy(true);
    try {
      const next = await fingerprintBrowserAPI.deleteProfile(profileId, true);
      setStatus(next);
      notificationService.success(t('fingerprintBrowser.profileDeleted'), { duration: 1800 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('delete profile failed', err);
      notificationService.error(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleCopyCdpUrl = async (cdpUrl: string) => {
    try {
      await navigator.clipboard.writeText(cdpUrl);
      notificationService.success(t('fingerprintBrowser.cdpCopied'), { duration: 1800 });
    } catch {
      notificationService.info(cdpUrl, { duration: 4000 });
    }
  };

  const handleOpenRuntimeDir = async () => {
    try {
      await fingerprintBrowserAPI.openRuntimeDir();
    } catch (err) {
      log.error('open runtime dir failed', err);
      notificationService.error(t('messages.updateFailed'));
    }
  };

  const isInstalling = busy && progress !== null && progress.phase !== 'completed' && progress.phase !== 'error';
  const statusTone: 'success' | 'warning' | 'neutral' = !status
    ? 'neutral'
    : isInstalling || status.installing
      ? 'warning'
      : status.installed
        ? status.enabled
          ? 'success'
          : 'neutral'
        : 'neutral';

  const statusLabel = !status
    ? t('loading.text')
    : isInstalling || status.installing
      ? progress?.percent != null
        ? `${t('fingerprintBrowser.statusInstalling')} ${Math.round(progress.percent)}%`
        : t('fingerprintBrowser.statusInstalling')
      : status.installed
        ? status.enabled
          ? t('fingerprintBrowser.statusReady', { version: status.kernelVersion || 'local' })
          : t('fingerprintBrowser.statusInstalledDisabled', { version: status.kernelVersion || 'local' })
        : t('fingerprintBrowser.statusNotInstalled');

  const statusDesc = progress && progress.phase !== 'completed'
    ? `${progress.message || ''}${
        progress.downloadedBytes > 0
          ? ` (${formatBytes(progress.downloadedBytes)}${
              progress.totalBytes ? ` / ${formatBytes(progress.totalBytes)}` : ''
            })`
          : ''
      }`
    : status?.installed
      ? status.executablePath || status.runtimeDir
      : t('fingerprintBrowser.kernelDesc');

  const profileOptions: ComboboxOption[] = (status?.profiles ?? []).map(profile => ({
    value: profile.id,
    label: `${profile.name} (seed ${profile.seed})`,
  }));

  const runningByProfile = new Map(
    (status?.runningInstances ?? []).map(instance => [instance.profileId, instance]),
  );

  // Engine semantics: `configuredEngine` is the user's target kernel,
  // `engine` is what actually runs. When they differ the configured kernel
  // is missing locally and the legacy chromium kernel is serving as fallback.
  const configuredEngine: BrowserEngineKind =
    status?.configuredEngine ?? status?.engine ?? 'camoufox';
  const effectiveEngine: BrowserEngineKind = status?.engine ?? configuredEngine;
  const engineFallbackActive =
    configuredEngine === 'camoufox' && effectiveEngine === 'chromium';
  const camoufoxPending = engineFallbackActive;
  const effectiveEngineLabel =
    effectiveEngine === 'chromium'
      ? t('fingerprintBrowser.engineNameChromium')
      : t('fingerprintBrowser.engineNameCamoufox');

  const engineOptions: ComboboxOption[] = [
    { value: 'camoufox', label: t('fingerprintBrowser.engineOptionCamoufox') },
    { value: 'chromium', label: t('fingerprintBrowser.engineOptionChromium') },
  ];

  const engineRowDesc = engineFallbackActive
    ? t('fingerprintBrowser.engineFallbackActiveDesc')
    : status?.installed
      ? t('fingerprintBrowser.engineActiveDesc', {
          engine: effectiveEngineLabel,
          version: status.kernelVersion || 'local',
        })
      : t('fingerprintBrowser.engineDesc');

  const localImportDesc =
    configuredEngine === 'chromium'
      ? t('fingerprintBrowser.localImportDescChromium')
      : t('fingerprintBrowser.localImportDescCamoufox');
  const localImportPlaceholder =
    configuredEngine === 'chromium'
      ? t('fingerprintBrowser.localImportPlaceholderChromium')
      : t('fingerprintBrowser.localImportPlaceholderCamoufox');

  return (
    <ConfigPageSection
      title={t('fingerprintBrowser.sectionTitle')}
      description={t('fingerprintBrowser.sectionDesc')}
      extra={
        <ConfigRefreshButton
          tooltip={t('computerUse.refreshStatus')}
          loading={loading}
          disabled={busy}
          onClick={() => void refresh()}
        />
      }
    >
      <ConfigMessage message={error ? { type: 'error', text: error } : null} />

      {engineFallbackActive && (
        <ConfigMessage
          message={{ type: 'warning', text: t('fingerprintBrowser.fallbackWarning') }}
        />
      )}

      <ConfigPageRow
        label={t('fingerprintBrowser.engineRow')}
        description={engineRowDesc}
        align="center"
      >
        <div className="openbitfun-runtime-settings__row-control">
          <Select
            size="sm"
            aria-label={t('fingerprintBrowser.engineRow')}
            value={configuredEngine}
            options={engineOptions}
            disabled={busy}
            onValueChange={value => void handleEngineChange(value)}
          />
        </div>
      </ConfigPageRow>

      <ConfigPageRow
        label={t('fingerprintBrowser.kernelStatus')}
        description={statusDesc}
        align="center"
        className="openbitfun-runtime-settings__status-row"
      >
        <div
          className="openbitfun-runtime-settings__status-actions"
          data-openbitfun-component="runtime-settings"
          data-openbitfun-part="control"
        >
          <StatusPill tone={statusTone} role="status" title={status?.executablePath || status?.runtimeDir}>
            {statusLabel}
          </StatusPill>
          <Button
            className="openbitfun-runtime-settings__row-action-btn"
            size="sm"
            variant={status?.installed && !camoufoxPending ? 'outline' : 'primary'}
            disabled={busy || loading || Boolean(status?.installing)}
            onClick={() => void handleInstall()}
          >
            {status?.installed
              ? camoufoxPending
                ? t('fingerprintBrowser.installCamoufox')
                : t('fingerprintBrowser.reinstall')
              : t('fingerprintBrowser.install')}
          </Button>
          <Button
            className="openbitfun-runtime-settings__row-action-btn"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void handleOpenRuntimeDir()}
          >
            {t('fingerprintBrowser.openDir')}
          </Button>
          {status?.installed && (
            <Button
              className="openbitfun-runtime-settings__row-action-btn"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void handleUninstall()}
            >
              {t('fingerprintBrowser.uninstall')}
            </Button>
          )}
        </div>
      </ConfigPageRow>

      {status?.installed && (
        <>
          <ConfigPageRow
            label={t('fingerprintBrowser.enable')}
            description={t('fingerprintBrowser.enableDesc')}
            align="center"
          >
            <div className="openbitfun-runtime-settings__row-control">
              <Switch
                aria-label={t('fingerprintBrowser.enable')}
                checked={status.enabled}
                disabled={busy}
                onChange={e => void handleToggleEnabled(e.target.checked)}
              />
            </div>
          </ConfigPageRow>

          <ConfigPageRow
            label={t('fingerprintBrowser.useWithSlipwing')}
            description={
              status.slipwingInjected
                ? t('fingerprintBrowser.slipwingInjectedActive')
                : t('fingerprintBrowser.useWithSlipwingDesc')
            }
            align="center"
          >
            <div className="openbitfun-runtime-settings__row-control">
              <Switch
                aria-label={t('fingerprintBrowser.useWithSlipwing')}
                checked={status.useWithSlipwing}
                disabled={busy || !status.enabled}
                onChange={e => void handleToggleSlipwing(e.target.checked)}
              />
            </div>
          </ConfigPageRow>

          <ConfigPageRow
            label={t('fingerprintBrowser.defaultProfile')}
            description={t('fingerprintBrowser.defaultProfileDesc')}
            align="center"
          >
            <div className="openbitfun-runtime-settings__row-control">
              <Select
                size="sm"
                value={status.defaultProfileId}
                options={profileOptions}
                disabled={busy || profileOptions.length === 0}
                onValueChange={value => void handleDefaultProfileChange(value)}
              />
            </div>
          </ConfigPageRow>
        </>
      )}

      <Disclosure summary={t('fingerprintBrowser.profilesDisclosure', { count: status?.profiles?.length ?? 0 })}>
        {(status?.profiles ?? []).map(profile => {
          const running = runningByProfile.get(profile.id);
          const isDefault = status?.defaultProfileId === profile.id;
          const summaryParts = [
            `seed ${profile.seed}`,
            profile.brand,
            profile.platform || undefined,
            profile.timezone || undefined,
            profile.proxyServer ? `proxy` : undefined,
            isDefault ? t('fingerprintBrowser.defaultBadge') : undefined,
          ].filter(Boolean);

          return (
            <ConfigPageRow
              key={profile.id}
              label={profile.name}
              description={running?.cdpUrl ? `${summaryParts.join(' · ')} · ${running.cdpUrl}` : summaryParts.join(' · ')}
              align="center"
              className="openbitfun-runtime-settings__status-row"
            >
              <div className="openbitfun-runtime-settings__status-actions">
                {running && (
                  <StatusPill tone="success">
                    {running.cdpPort ? `CDP :${running.cdpPort}` : t('fingerprintBrowser.loginActive')}
                  </StatusPill>
                )}
                {running?.cdpUrl && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void handleCopyCdpUrl(running.cdpUrl!)}
                  >
                    {t('fingerprintBrowser.copyCdp')}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !status?.installed}
                  onClick={() => void handleLaunchProfile(profile.id, 'login')}
                >
                  {t('fingerprintBrowser.openLogin')}
                </Button>
                {running ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void handleStopProfile(profile.id)}
                  >
                    {t('fingerprintBrowser.stop')}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !status?.installed}
                    onClick={() => void handleLaunchProfile(profile.id, 'cdp')}
                  >
                    {t('fingerprintBrowser.startCdp')}
                  </Button>
                )}
                {profile.id !== 'agent-default' && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void handleDeleteProfile(profile.id)}
                  >
                    {t('fingerprintBrowser.delete')}
                  </Button>
                )}
              </div>
            </ConfigPageRow>
          );
        })}

        <ConfigPageRow
          label={t('fingerprintBrowser.newProfileName')}
          description={t('fingerprintBrowser.newProfileHint')}
          align="center"
        >
          <div className="openbitfun-runtime-settings__status-actions">
            <Input
              size="sm"
              aria-label={t('fingerprintBrowser.newProfileName')}
              placeholder={t('fingerprintBrowser.newProfileNamePlaceholder')}
              value={newName}
              onChange={e => setNewName(e.target.value)}
            />
            <Input
              size="sm"
              type="number"
              aria-label={t('fingerprintBrowser.seed')}
              placeholder={t('fingerprintBrowser.seedPlaceholder')}
              value={newSeed}
              onChange={e => setNewSeed(e.target.value)}
            />
          </div>
        </ConfigPageRow>

        <ConfigPageRow label={t('fingerprintBrowser.brandAndPlatform')} align="center">
          <div className="openbitfun-runtime-settings__status-actions">
            <Select
              size="sm"
              value={newBrand}
              options={BRAND_OPTIONS}
              onValueChange={v => setNewBrand(String(v))}
            />
            <Select
              size="sm"
              value={newPlatform}
              options={PLATFORM_OPTIONS}
              onValueChange={v => setNewPlatform(String(v))}
            />
          </div>
        </ConfigPageRow>

        <ConfigPageRow label={t('fingerprintBrowser.networkOptional')} align="center">
          <div className="openbitfun-runtime-settings__status-actions">
            <Input
              size="sm"
              aria-label={t('fingerprintBrowser.timezone')}
              placeholder="Asia/Shanghai"
              value={newTimezone}
              onChange={e => setNewTimezone(e.target.value)}
            />
            <Input
              size="sm"
              aria-label={t('fingerprintBrowser.proxy')}
              placeholder="http://127.0.0.1:7890"
              value={newProxy}
              onChange={e => setNewProxy(e.target.value)}
            />
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !newName.trim()}
              onClick={() => void handleCreateProfile()}
            >
              {t('fingerprintBrowser.createProfile')}
            </Button>
          </div>
        </ConfigPageRow>
      </Disclosure>

      <Disclosure summary={t('fingerprintBrowser.advancedDisclosure')}>
        <ConfigPageRow
          label={t('fingerprintBrowser.localImport')}
          description={localImportDesc}
          align="center"
        >
          <div className="openbitfun-runtime-settings__status-actions">
            <Input
              size="sm"
              aria-label={t('fingerprintBrowser.localImport')}
              placeholder={localImportPlaceholder}
              value={localPath}
              onChange={e => setLocalPath(e.target.value)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !localPath.trim()}
              onClick={() => void handleImportLocal()}
            >
              {t('fingerprintBrowser.importBtn')}
            </Button>
          </div>
        </ConfigPageRow>

        <ConfigPageRow
          label={t('fingerprintBrowser.idleTimeout')}
          description={t('fingerprintBrowser.idleTimeoutDesc')}
          align="center"
        >
          <div className="openbitfun-runtime-settings__status-actions">
            <Input
              size="sm"
              type="number"
              aria-label={t('fingerprintBrowser.idleTimeout')}
              placeholder={t('fingerprintBrowser.idleTimeoutPlaceholder')}
              value={idleTimeout}
              onChange={e => setIdleTimeout(e.target.value)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void handleSaveIdleTimeout()}
            >
              {t('fingerprintBrowser.saveIdleTimeout')}
            </Button>
          </div>
        </ConfigPageRow>

        <ConfigPageRow
          label={t('fingerprintBrowser.mirrorPrefix')}
          description={t('fingerprintBrowser.mirrorPrefixDesc')}
          align="center"
        >
          <div className="openbitfun-runtime-settings__status-actions">
            <Input
              size="sm"
              aria-label={t('fingerprintBrowser.mirrorPrefix')}
              placeholder="https://gh-proxy.com/"
              value={mirrorPrefix}
              onChange={e => setMirrorPrefix(e.target.value)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void handleSaveMirror()}
            >
              {t('fingerprintBrowser.saveMirror')}
            </Button>
          </div>
        </ConfigPageRow>
      </Disclosure>
    </ConfigPageSection>
  );
}
