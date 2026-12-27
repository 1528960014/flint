/// <reference types="vitest/importMeta" />
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import {
  activeAppUpdateDownload,
  pendingAppUpdateAction,
  reconcileAppUpdateNotice,
  runAppUpdateAction,
  stagedUpdateKey,
  updateDownloadInProgress,
} from '@/app/startup/deferredStartupSystems';
import { useTranslation } from 'react-i18next';
import { Button, Switch } from '@openbitfun/ui';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import {
  ConfigMessage,
  ConfigPageRow,
  ConfigPageSection,
} from '@/infrastructure/config/components/common';
import {
  appUpdateAPI,
  type AppUpdateStatus,
  type DownloadProgressState,
} from '@/infrastructure/api/service-api/AppUpdateAPI';
import { manualStage, openUpdateRelease, releaseIndexUrl } from '@/infrastructure/api/service-api/appUpdatePolicy';
import { isDesktopRuntime, isElectronRuntime } from '@/infrastructure/runtime';
import { createLogger } from '@/shared/utils/logger';
import './AppUpdateSettingsSection.scss';

const log = createLogger('AppUpdateSettingsSection');

const DEFAULT_UPDATE_REPO = 'YunMengXue42/flint';

type ReleaseFacts = Pick<AppUpdateStatus,
  'currentVersion' | 'installedReleaseTag' | 'latestRelease' | 'updateAvailable' | 'canSelfUpdate'>;

function releaseAction(status: ReleaseFacts, electron: boolean) {
  const release = status.latestRelease;
  if (!release?.assetName) return 'no-package';

  // A Tauri ZIP and an Electron installer are not interchangeable, including when
  // the renderer is paired with an older host. Don't offer the wrong staging action.
  const name = release.assetName;
  const wrongPackage = electron ? /^flint-preview-.*\.zip$/i.test(name)
    : !/\.zip$/i.test(name) || /^flint-electron-/i.test(name);
  if (wrongPackage) return 'no-package';

  const base = (version: string) => version.replace(/^v/i, '').split(/[-+]/, 1)[0];
  if (electron && !status.installedReleaseTag && release.prerelease
    && base(release.tagName) === base(status.currentVersion)) return 'compare';
  if (!status.updateAvailable) return 'current';
  return status.canSelfUpdate && (!electron || release.checksumsUrl) ? 'download' : 'open-release';
}

function revealsPackage(staged: AppUpdateStatus['staged']): boolean {
  return !!staged && 'applyMode' in staged && staged.applyMode === 'reveal-package';
}

function missingAsset(detail: string): boolean {
  return detail.includes('No Windows portable release found on GitHub')
    || detail.includes('No compatible Electron release artifact found on GitHub')
    || detail.includes('No compatible Electron package for this installation');
}

function formatBytes(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export const AppUpdateSettingsSection: React.FC = () => {
  const { t } = useTranslation('settings/application');
  const tRef = useRef(t);
  tRef.current = t;
  const isDesktop = isDesktopRuntime();
  const electron = isElectronRuntime();
  const manualHint = `${t('updates.actions.openRelease')} → ${t('common:actions.download')} Electron`
    + (electron ? '' : ' (Windows: *-setup.exe / *-portable.exe)');
  const channel = electron ? 'Electron' : 'Tauri (.zip)';
  const missingHint = `${channel}: ${t('common:computerSharing.permissionStates.unavailable')}. ${manualHint}`;
  const [status, setStatus] = useState<AppUpdateStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const pending = useStore(pendingAppUpdateAction);
  const [restarting, setRestarting] = useState(false);
  const [autoUpdate, setAutoUpdate] = useState<boolean | null>(null);
  const mounted = useRef(false);
  const [savingAutoUpdate, setSavingAutoUpdate] = useState(false);
  const [cancellingDownload, setCancellingDownload] = useState(false);
  const [message, setMessage] = useState<{
    type: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);

  const loadStatus = useCallback(async () => {
    if (!isDesktop) {
      setLoading(false);
      return;
    }
    try {
      const next = await appUpdateAPI.getStatus();
      if (mounted.current) {
        setStatus(next);
        reconcileAppUpdateNotice(next);
        activeAppUpdateDownload.setState(updateDownloadInProgress(next) ? next.download : null, true);
      }
    } catch (error) {
      log.error('Failed to load app update status', error);
      if (mounted.current) {
        const detail = error instanceof Error ? error.message : String(error);
        setMessage({ type: 'error', text: tRef.current('updates.messages.checkFailed', { detail }) });
      }
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [isDesktop]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isDesktop) return;
    let active = true;
    void loadStatus();
    void configManager
      .getOptionalConfig<boolean>('app.auto_update')
      .then((val) => {
        if (active) setAutoUpdate(val ?? true);
      })
      .catch(error => {
        if (active) {
          log.error('Failed to read app.auto_update', { error });
          const detail = error instanceof Error ? error.message : String(error);
          setMessage({ type: 'error', text: tRef.current('updates.messages.checkFailed', { detail }) });
        }
      });
    return () => {
      active = false;
    };
  }, [isDesktop, loadStatus]);

  const handleAutoUpdateToggle = useCallback(async (enabled: boolean) => {
    if (autoUpdate === null || savingAutoUpdate) return;
    const previous = autoUpdate;
    setAutoUpdate(enabled);
    setSavingAutoUpdate(true);
    try {
      await configManager.setConfig('app.auto_update', enabled);
    } catch (error) {
      log.error('Failed to update app.auto_update', error);
      if (mounted.current) {
        setAutoUpdate(previous);
        const detail = error instanceof Error ? error.message : String(error);
        setMessage({ type: 'error', text: t('updates.messages.applyFailed', { detail }) });
      }
    } finally {
      if (mounted.current) setSavingAutoUpdate(false);
    }
  }, [autoUpdate, savingAutoUpdate, t]);

  useEffect(() => {
    if (!isDesktop) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void appUpdateAPI
      .onDownloadProgress((progress: DownloadProgressState) => {
        if (!active) return;
        setStatus((prev) => (prev ? { ...prev, download: progress } : prev));
        if (['downloading', 'verifying', 'extracting'].includes(progress.phase)) {
          activeAppUpdateDownload.setState(progress, true);
        } else {
          activeAppUpdateDownload.setState(null, true);
        }
        if (['ready', 'error', 'cancelled'].includes(progress.phase)) void loadStatus();
      })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unlisten?.();
    };
  }, [isDesktop, loadStatus]);

  useEffect(() => {
    if (!isDesktop || typeof appUpdateAPI.onApplyAborted !== 'function') return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void appUpdateAPI
      .onApplyAborted(() => {
        if (!active) return;
        setRestarting(false);
        setMessage(null);
      })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unlisten?.();
    };
  }, [isDesktop]);

  const openRelease = useCallback(async (tag?: string) => {
    try {
      await openUpdateRelease(status?.repo, tag);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      setMessage({ type: 'error', text: t('updates.messages.checkFailed', { detail }) });
    }
  }, [status?.repo, t]);

  const reportMissingPackage = useCallback(() => {
    setMessage({ type: 'info', text: missingHint });
    setStatus(prev => prev && { ...prev, latestRelease: null, updateAvailable: !!prev.staged });
  }, [missingHint]);

  const handleCheck = useCallback(async () => {
    setMessage(null);
    try {
      const next = await appUpdateAPI.checkForUpdates();
      if (!mounted.current) return;
      setStatus(next);
      const action = releaseAction(next, electron);
      if (next.staged) {
        setMessage({ type: 'info', text: revealsPackage(next.staged)
          ? t('common:file.reveal') : t('updates.messages.stagedReady') });
      } else if (!next.latestRelease || action === 'no-package') {
        setMessage({ type: 'info', text: missingHint });
      } else if (action === 'download' || action === 'open-release') {
        const found = t('updates.messages.updateFound', { tag: next.latestRelease.tagName });
        setMessage({ type: 'info', text: action === 'download' ? found : `${found}. ${manualHint}` });
      } else if (action === 'compare') {
        setMessage({ type: 'info', text: `GitHub Pre-release: ${next.latestRelease.tagName}. ${manualHint}` });
      } else {
        // The Tauri host reports the latest compatible ZIP, not the latest GitHub tag.
        setMessage({ type: 'success', text: electron ? t('updates.messages.upToDate')
          : `${channel}: ${t('updates.messages.upToDate')}. ${manualHint}` });
      }
    } catch (error) {
      if (!mounted.current) return;
      const detail = error instanceof Error ? error.message : String(error);
      if (missingAsset(detail)) {
        reportMissingPackage();
        return;
      }
      log.error('Failed to check for updates', error);
      setMessage({
        type: 'error',
        text: t('updates.messages.checkFailed', { detail }),
      });
    }
  }, [channel, electron, manualHint, missingHint, reportMissingPackage, t]);

  // The host commands apply/discard the current slot, not a caller-supplied tag.
  // If it changed since render, show the new facts and require a new click.
  const verifyStage = useCallback(async () => {
    const latest = await appUpdateAPI.getStatus();
    if (!mounted.current) return false;
    if (stagedUpdateKey(status?.staged) !== stagedUpdateKey(latest.staged) || updateDownloadInProgress(latest)) {
      setStatus(latest);
      return false;
    }
    return true;
  }, [status?.staged]);

  const handleDownload = useCallback(async () => {
    setMessage(null);
    try {
      const tag = status?.latestRelease?.tagName;
      if (!tag || !(await verifyStage())) return;
      const next = await appUpdateAPI.downloadUpdate(tag);
      if (!mounted.current) return;
      setStatus(next);
      if (next.download?.error || next.download?.phase === 'error') {
        const detail = next.download.error || t('common:status.error');
        if (missingAsset(detail)) {
          reportMissingPackage();
          return;
        }
        setMessage({
          type: 'error',
          text: t('updates.messages.downloadFailed', { detail }),
        });
        return;
      }
      if (!updateDownloadInProgress(next) && next.staged?.releaseTag === tag) {
        setMessage({ type: 'success', text: revealsPackage(next.staged)
          ? t('common:file.reveal') : t('updates.messages.downloadComplete') });
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (missingAsset(detail)) {
        reportMissingPackage();
        return;
      }
      log.error('Failed to download update', error);
      setMessage({
        type: 'error',
        text: t('updates.messages.downloadFailed', { detail }),
      });
      await loadStatus();
    }
  }, [loadStatus, reportMissingPackage, status?.latestRelease?.tagName, t, verifyStage]);

  const handleApplyAndRestart = useCallback(async () => {
    setMessage(null);
    try {
      if (!status?.staged || !(await verifyStage())) return;
      const reveal = revealsPackage(status?.staged);
      setMessage({ type: 'info', text: reveal
        ? t('common:file.revealOpening') : t('updates.messages.restarting') });
      await appUpdateAPI.applyStagedAndRestart();
      if (!mounted.current) return;
      // Only reveal-package opens the containing folder without restarting.
      if (!reveal) setRestarting(true);
    } catch (error) {
      if (!mounted.current) return;
      setRestarting(false);
      const detail = error instanceof Error ? error.message : String(error);
      log.error('Failed to apply staged update', error);
      setMessage({
        type: 'error',
        text: t('updates.messages.applyFailed', { detail }),
      });
    }
  }, [status?.staged, t, verifyStage]);

  const handleDiscardStaged = useCallback(async () => {
    setMessage(null);
    try {
      if (!status?.staged || !(await verifyStage())) return;
      const next = await appUpdateAPI.discardStaged();
      if (!mounted.current) return;
      setStatus(next);
      if (!next.staged) setMessage({ type: 'info', text: t('updates.messages.stagedDiscarded') });
    } catch (error) {
      if (!mounted.current) return;
      const detail = error instanceof Error ? error.message : String(error);
      setMessage({
        type: 'error',
        text: t('updates.messages.discardFailed', { detail }),
      });
    }
  }, [status?.staged, t, verifyStage]);

  if (!isDesktop) {
    return null;
  }

  const downloadPhase = status?.download.phase ?? 'idle';
  const isBusyDownloading = updateDownloadInProgress(status);
  const busy = loading || pending !== null || restarting || isBusyDownloading;
  const staged = status?.staged ?? null;
  const latestRelease = status?.latestRelease ?? null;
  const hasRemoteUpdate =
    Boolean(latestRelease) &&
    status?.updateAvailable === true &&
    (!staged || staged.releaseTag !== latestRelease?.tagName);

  const action = status && releaseAction(status, electron);
  const canDownload = hasRemoteUpdate && action === 'download';
  const alternatives = latestRelease && 'alternativeAssetNames' in latestRelease
    && Array.isArray(latestRelease.alternativeAssetNames)
    ? latestRelease.alternativeAssetNames.filter((name): name is string => typeof name === 'string') : [];

  const versionSummary = [
    `v${status?.currentVersion ?? '—'}`,
    status?.installedReleaseTag ? `(${status.installedReleaseTag})` : null,
    status?.installedGitHead ? status.installedGitHead.slice(0, 9) : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <ConfigPageSection
      title={t('updates.title')}
      description={t('updates.description', { repo: status?.repo ?? DEFAULT_UPDATE_REPO })}
    >
      <div className="flint-app-update" data-openbitfun-component="application-settings" data-openbitfun-part="updates">
        <ConfigMessage message={message} />

        <ConfigPageRow
          label={t('updates.autoCheck.label', { defaultValue: '自动检查更新' })}
          description={t('updates.autoCheck.description', { defaultValue: '启动与空闲时自动检查是否有新版本发布' })}
          align="center"
        >
          <Switch
            checked={autoUpdate === true}
            disabled={autoUpdate === null || savingAutoUpdate}
            onChange={(event) => void handleAutoUpdateToggle(event.target.checked)}
          />
        </ConfigPageRow>

        <ConfigPageRow
          label={t('updates.currentVersionLabel')}
          description={loading ? t('updates.loading') : versionSummary}
          align="center"
          balanced
        >
          <div className="flint-app-update__actions">
            <Button
              type="button"
              variant="outline"
              size="sm"
              loading={pending === 'check'}
              disabled={busy}
              onClick={() => void runAppUpdateAction('check', handleCheck)}
            >
              {t('updates.actions.check')}
            </Button>
            {(!electron || !hasRemoteUpdate) && (
              <Button type="button" variant="quiet" size="sm" onClick={() => void openRelease()}>
                {t('updates.actions.openRelease')} · GitHub Releases
              </Button>
            )}
          </div>
        </ConfigPageRow>

        {staged && (
          <div key={stagedUpdateKey(staged)} className="flint-app-update__card" data-testid="staged-update-card">
            <div className="flint-app-update__card-header">
              <span className="flint-app-update__card-title">
                {staged.source === 'github'
                  ? t('updates.staged.githubTitle', { tag: staged.releaseTag ?? '' })
                  : t('updates.staged.localTitle')}
              </span>
              <div className="flint-app-update__actions">
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  loading={pending === 'apply' || restarting}
                  disabled={busy}
                  onClick={() => status && manualStage(status, electron) ? void openRelease(staged.releaseTag ?? undefined) : void runAppUpdateAction('apply', handleApplyAndRestart)}
                >
                  {status && manualStage(status, electron) ? t('updates.actions.openRelease') : revealsPackage(staged) ? t('common:file.reveal') : t('updates.actions.restartAndApply')}
                </Button>
                <Button
                  type="button"
                  variant="quiet"
                  size="sm"
                  disabled={busy}
                  onClick={() => void runAppUpdateAction('discard', handleDiscardStaged)}
                >
                  {t('updates.actions.discard')}
                </Button>
              </div>
            </div>
            <div className="flint-app-update__meta">
              {staged.sourceRevision && (
                <span>
                  {t('updates.staged.revision')}:{' '}
                  <span className="flint-app-update__code">{staged.sourceRevision}</span>
                </span>
              )}
              <span>
                SHA-256:{' '}
                <span className="flint-app-update__code">
                  {staged.binarySha256.slice(0, 16)}…
                </span>{' '}
                ({formatBytes(staged.binaryBytes)})
              </span>
            </div>
          </div>
        )}

        {isBusyDownloading && status?.download && (
          <div className="flint-app-update__card" data-testid="download-progress-card">
            <div className="flint-app-update__card-header">
              <span className="flint-app-update__card-title">
                {t(`updates.phases.${downloadPhase}`, {
                  defaultValue: downloadPhase,
                })}
              </span>
              <span className="flint-app-update__meta">
                {formatBytes(status.download.downloadedBytes)}
                {status.download.totalBytes
                  ? ` / ${formatBytes(status.download.totalBytes)}`
                  : ''}
                {typeof status.download.percent === 'number'
                  ? ` (${status.download.percent}%)`
                  : ''}
              </span>
            </div>
            {status.download.taskId && (
              <Button size="sm" variant="quiet" loading={cancellingDownload} disabled={cancellingDownload} onClick={() => {
                const id = status.download.taskId;
                if (!id || cancellingDownload) return;
                setCancellingDownload(true);
                void appUpdateAPI.cancelDownload(id)
                  .catch(error => {
                    if (mounted.current) {
                      setMessage({ type: 'error', text: t('updates.messages.downloadFailed', { detail: String(error) }) });
                    }
                  })
                  .finally(() => {
                    if (mounted.current) setCancellingDownload(false);
                  });
              }}>{t('common:actions.cancel')}</Button>
            )}
            <div className="flint-app-update__progress-bar">
              <div
                className="flint-app-update__progress-fill"
                style={{ transform: `scaleX(${(status.download.percent ?? 0) / 100})` }}
              />
            </div>
          </div>
        )}

        {(hasRemoteUpdate || action === 'compare') && latestRelease && !isBusyDownloading && (
          <div className="flint-app-update__card" data-testid="remote-release-card">
            <div className="flint-app-update__card-header">
              <span className="flint-app-update__card-title">
                {latestRelease.name || latestRelease.tagName}
              </span>
              <div className="flint-app-update__actions">
                {canDownload && (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={busy}
                    onClick={() => void runAppUpdateAction('download', handleDownload)}
                  >
                    {t('updates.actions.download', {
                      size: formatBytes(latestRelease.assetSize),
                    })}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void openRelease(latestRelease.tagName)}
                >
                  {t('updates.actions.openRelease')}
                </Button>
              </div>
            </div>
            <div className="flint-app-update__meta">
              <span>{t('common:actions.download')}: <code>{latestRelease.assetName}</code></span>
              {alternatives.length > 0 && (
                <span>{t('updates.actions.openRelease')}: <code>{alternatives.join(' · ')}</code></span>
              )}
            </div>
            {latestRelease.body && (
              <pre className="flint-app-update__notes">{latestRelease.body}</pre>
            )}
          </div>
        )}
      </div>
    </ConfigPageSection>
  );
};

export default AppUpdateSettingsSection;

// In-source tests (Vitest includeSource): the legacy host can return no release,
// or a previous compatible ZIP. Neither result describes the Electron channel.
if (import.meta.env.DEV && import.meta.vitest) {
  const { expect, it } = import.meta.vitest;
  const tagName = 'v1.0.12-preview.20261210-1';
  const setup = 'Flint-Electron-win-x64-20261210-1-setup.exe';
  const portable = 'Flint-Electron-win-x64-20261210-1-portable.exe';
  const zip = 'Flint-Preview-win-x64-20261210-1.zip';
  const repo = 'example/flint';
  const index = 'https://github.com/example/flint/releases';
  const facts = (assetName?: string): ReleaseFacts => ({
    currentVersion: '1.0.12', installedReleaseTag: 'v1.0.12-preview.20261209-1',
    canSelfUpdate: true, updateAvailable: !!assetName,
    latestRelease: assetName ? {
      tagName, name: tagName, body: '', prerelease: true, htmlUrl: `${index}/tag/${tagName}`,
      assetName, checksumsUrl: index + "/SHA256SUMS.txt", assetSize: 128, assetUrl: `${index}/download/${tagName}/${assetName}`,
    } : null,
  });

  it('offers Electron setup and portable packages without staging either as a Tauri ZIP', () => {
    for (const name of [setup, portable]) {
      expect(releaseAction(facts(name), true)).toBe('download');
      expect(releaseAction(facts(name), false)).toBe('no-package');
    }
    expect(releaseAction(facts(zip), false)).toBe('download');
    expect(releaseAction(facts(zip), true)).toBe('no-package');
  });

  it('keeps missing ZIPs and same-base untagged previews on a manual release path', () => {
    expect(releaseAction(facts(), false)).toBe('no-package');
    expect(releaseAction({ ...facts(zip), updateAvailable: false }, false)).toBe('current');
    expect(releaseAction({ ...facts(setup), installedReleaseTag: null }, true)).toBe('compare');
    expect(releaseAction({ ...facts(setup), canSelfUpdate: false }, true)).toBe('open-release');
    expect(releaseIndexUrl(repo)).toBe(index);
    expect(missingAsset('No Windows portable release found on GitHub')).toBe(true);
    expect(missingAsset('GitHub Releases API returned HTTP 403')).toBe(false);
  });
}
