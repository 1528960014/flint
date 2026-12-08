import React, { useCallback, useEffect, useState } from 'react';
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
import { systemAPI } from '@/infrastructure/api/service-api/SystemAPI';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { createLogger } from '@/shared/utils/logger';
import './AppUpdateSettingsSection.scss';

const log = createLogger('AppUpdateSettingsSection');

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
  const isDesktop = isDesktopRuntime();
  const [status, setStatus] = useState<AppUpdateStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [autoUpdate, setAutoUpdate] = useState(true);
  const [savingAutoUpdate, setSavingAutoUpdate] = useState(false);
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
      setStatus(next);
    } catch (error) {
      log.error('Failed to load app update status', error);
    } finally {
      setLoading(false);
    }
  }, [isDesktop]);

  useEffect(() => {
    void loadStatus();
    void configManager
      .getOptionalConfig<boolean>('app.auto_update')
      .then((val) => {
        if (typeof val === 'boolean') setAutoUpdate(val);
      })
      .catch(() => undefined);
  }, [loadStatus]);

  const handleAutoUpdateToggle = useCallback(async (enabled: boolean) => {
    const previous = autoUpdate;
    setAutoUpdate(enabled);
    setSavingAutoUpdate(true);
    try {
      await configManager.setConfig('app.auto_update', enabled);
    } catch (error) {
      log.error('Failed to update app.auto_update', error);
      setAutoUpdate(previous);
    } finally {
      setSavingAutoUpdate(false);
    }
  }, [autoUpdate]);

  useEffect(() => {
    if (!isDesktop) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void appUpdateAPI
      .onDownloadProgress((progress: DownloadProgressState) => {
        if (!active) return;
        setStatus((prev) => (prev ? { ...prev, download: progress } : prev));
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

  const handleCheck = useCallback(async () => {
    setChecking(true);
    setMessage(null);
    try {
      const next = await appUpdateAPI.checkForUpdates();
      setStatus(next);
      if (next.staged) {
        setMessage({ type: 'info', text: t('updates.messages.stagedReady') });
      } else if (next.updateAvailable && next.latestRelease) {
        setMessage({
          type: 'info',
          text: t('updates.messages.updateFound', { tag: next.latestRelease.tagName }),
        });
      } else {
        setMessage({ type: 'success', text: t('updates.messages.upToDate') });
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log.error('Failed to check for updates', error);
      setMessage({
        type: 'error',
        text: t('updates.messages.checkFailed', { detail }),
      });
    } finally {
      setChecking(false);
    }
  }, [t]);

  const handleDownload = useCallback(async () => {
    setMessage(null);
    try {
      const next = await appUpdateAPI.downloadUpdate(status?.latestRelease?.tagName);
      setStatus(next);
      if (next.download?.error) {
        setMessage({
          type: 'error',
          text: t('updates.messages.downloadFailed', { detail: next.download.error }),
        });
        return;
      }
      setMessage({ type: 'success', text: t('updates.messages.downloadComplete') });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log.error('Failed to download update', error);
      setMessage({
        type: 'error',
        text: t('updates.messages.downloadFailed', { detail }),
      });
      await loadStatus();
    }
  }, [loadStatus, status?.latestRelease?.tagName, t]);

  const handleApplyAndRestart = useCallback(async () => {
    setApplying(true);
    setMessage(null);
    try {
      setMessage({ type: 'info', text: t('updates.messages.restarting') });
      await appUpdateAPI.applyStagedAndRestart();
    } catch (error) {
      setApplying(false);
      const detail = error instanceof Error ? error.message : String(error);
      log.error('Failed to apply staged update', error);
      setMessage({
        type: 'error',
        text: t('updates.messages.applyFailed', { detail }),
      });
    }
  }, [t]);

  const handleDiscardStaged = useCallback(async () => {
    setMessage(null);
    try {
      const next = await appUpdateAPI.discardStaged();
      setStatus(next);
      setMessage({ type: 'info', text: t('updates.messages.stagedDiscarded') });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      setMessage({
        type: 'error',
        text: t('updates.messages.discardFailed', { detail }),
      });
    }
  }, [t]);

  if (!isDesktop) {
    return null;
  }

  const downloadPhase = status?.download.phase ?? 'idle';
  const isBusyDownloading =
    downloadPhase === 'downloading' ||
    downloadPhase === 'verifying' ||
    downloadPhase === 'extracting';
  const staged = status?.staged ?? null;
  const latestRelease = status?.latestRelease ?? null;
  const hasRemoteUpdate =
    Boolean(latestRelease) &&
    status?.updateAvailable === true &&
    (!staged || staged.releaseTag !== latestRelease?.tagName);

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
      description={t('updates.description', { repo: status?.repo ?? 'YunMengXue42/flint' })}
    >
      <div className="flint-app-update" data-openbitfun-component="application-settings" data-openbitfun-part="updates">
        <ConfigMessage message={message} />

        <ConfigPageRow
          label={t('updates.autoCheck.label', { defaultValue: '自动检查更新' })}
          description={t('updates.autoCheck.description', { defaultValue: '启动与空闲时自动检查是否有新版本发布' })}
          align="center"
        >
          <Switch
            checked={autoUpdate}
            disabled={savingAutoUpdate}
            onChange={(event) => void handleAutoUpdateToggle(event.target.checked)}
          />
        </ConfigPageRow>

        <ConfigPageRow
          label={t('updates.currentVersionLabel')}
          description={loading ? t('updates.loading') : versionSummary}
          align="center"
        >
          <div className="flint-app-update__actions">
            <Button
              type="button"
              variant="outline"
              size="sm"
              loading={checking}
              disabled={checking || isBusyDownloading || applying}
              onClick={() => void handleCheck()}
            >
              {t('updates.actions.check')}
            </Button>
          </div>
        </ConfigPageRow>

        {staged && (
          <div className="flint-app-update__card" data-testid="staged-update-card">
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
                  loading={applying}
                  disabled={applying || isBusyDownloading}
                  onClick={() => void handleApplyAndRestart()}
                >
                  {t('updates.actions.restartAndApply')}
                </Button>
                <Button
                  type="button"
                  variant="quiet"
                  size="sm"
                  disabled={applying || isBusyDownloading}
                  onClick={() => void handleDiscardStaged()}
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
            <div className="flint-app-update__progress-bar">
              <div
                className="flint-app-update__progress-fill"
                style={{ width: `${status.download.percent ?? 0}%` }}
              />
            </div>
          </div>
        )}

        {hasRemoteUpdate && latestRelease && !isBusyDownloading && (
          <div className="flint-app-update__card" data-testid="remote-release-card">
            <div className="flint-app-update__card-header">
              <span className="flint-app-update__card-title">
                {latestRelease.name || latestRelease.tagName}
              </span>
              <div className="flint-app-update__actions">
                {status?.canSelfUpdate && (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={applying}
                    onClick={() => void handleDownload()}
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
                  onClick={() => void systemAPI.openExternal(latestRelease.htmlUrl)}
                >
                  {t('updates.actions.openRelease')}
                </Button>
              </div>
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
