import { manualStage, openUpdateRelease } from '@/infrastructure/api/service-api/appUpdatePolicy';
import { createStore } from 'zustand/vanilla';
import type { AppUpdateStatus, DownloadProgressState, StagedUpdateInfo } from '@/infrastructure/api/service-api/AppUpdateAPI';
import {
  backgroundTaskScheduler,
  type BackgroundTaskHandle,
  type BackgroundTaskScheduler,
} from '@/shared/utils/backgroundTaskScheduler';
import { createLogger } from '@/shared/utils/logger';
import { startupTrace } from '@/shared/utils/startupTrace';

const log = createLogger('DeferredStartupSystems');

interface DeferredStartupLog {
  debug: (message: string, data?: unknown) => void;
  warn: (message: string, data?: unknown) => void;
  error: (message: string, data?: unknown) => void;
}

interface DeferredStartupTrace {
  markPhase: (phase: string, data?: Record<string, unknown>) => void;
}

export interface DeferredStartupSystemsDependencies {
  scheduler?: Pick<BackgroundTaskScheduler, 'schedule'>;
  log?: DeferredStartupLog;
  trace?: DeferredStartupTrace;
  initializeIdeControl?: () => Promise<void>;
  initializeMcpServers?: () => Promise<void>;
  initializeAcpClients?: () => Promise<void>;
  preloadDeferredRenderers?: () => Promise<void>;
  checkAppUpdates?: () => Promise<void>;
}

async function initializeIdeControlDefault(): Promise<void> {
  const { initializeIdeControl } = await import('@/shared/services/ide-control');
  await initializeIdeControl();
}

async function initializeMcpServersDefault(): Promise<void> {
  const { MCPAPI } = await import('@/infrastructure/api/service-api/MCPAPI');
  await MCPAPI.initializeServers();
}

async function initializeAcpClientsDefault(): Promise<void> {
  const { ACPClientAPI } = await import('@/infrastructure/api/service-api/ACPClientAPI');
  await ACPClientAPI.initializeClients();
}

/**
 * Heavy optional renderers (`katex` ~265 kB, `@xterm/xterm` ~755 kB) are loaded
 * strictly on demand when a message actually renders math formulas or terminal
 * output. Keep this step as a zero-cost no-op by default while preserving the
 * `DeferredStartupSystemsDependencies.preloadDeferredRenderers` injection seam.
 */
async function preloadDeferredRenderersDefault(): Promise<void> {}

// Settings and startup toasts operate on the same host staging slot. Never queue
// a second mutation: applying/discarding "whatever is staged next" is unsafe.
type UpdateAction = 'check' | 'download' | 'apply' | 'discard';
export const pendingAppUpdateAction = createStore<UpdateAction | null>(() => null);
export const activeAppUpdateDownload = createStore<DownloadProgressState | null>(() => null);
let updateRevision = 0;
let notice: { matches: (status: AppUpdateStatus) => boolean; dismiss: () => void } | undefined;

function retireUpdateNotice(): void {
  updateRevision++;
  const previous = notice;
  notice = undefined;
  previous?.dismiss();
}

export function reconcileAppUpdateNotice(status: AppUpdateStatus): void {
  if (notice && !notice.matches(status)) retireUpdateNotice();
}

export async function runAppUpdateAction(kind: UpdateAction, action: () => Promise<void>): Promise<void> {
  if (pendingAppUpdateAction.getState() !== null) return;
  pendingAppUpdateAction.setState(kind, true);
  try {
    retireUpdateNotice();
    await action();
  } finally {
    pendingAppUpdateAction.setState(null, true);
  }
}

type StagedPackage = StagedUpdateInfo & { applyMode?: string };

export function stagedUpdateKey(stage: StagedPackage | null | undefined): string | null {
  // Local stages may have no release tag, and a re-stage may reuse both tag and path.
  return stage ? JSON.stringify([
    stage.stageDir, stage.binarySha256, stage.binaryBytes, stage.source, stage.releaseTag,
    stage.stagedAtUtc, stage.sourceRevision, stage.frontendRevision, stage.applyMode, stage.checksumVerified,
  ]) : null;
}

export function updateDownloadInProgress(status: AppUpdateStatus | null): boolean {
  const phase = status?.download?.phase;
  return phase === 'downloading' || phase === 'verifying' || phase === 'extracting';
}

function isActiveDownloadPhase(phase?: string | null): boolean {
  return phase === 'downloading' || phase === 'verifying' || phase === 'extracting';
}

function formatDownloadBytes(bytes?: number | null): string {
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

export function formatAppUpdateProgressLabel(
  progress: DownloadProgressState,
  t: (key: string, params?: Record<string, unknown>) => string,
): string {
  const phaseText = t(`settings/application:updates.phases.${progress.phase}`, {
    defaultValue: progress.phase,
  });
  if (progress.phase !== 'downloading') return phaseText;
  const loaded = formatDownloadBytes(progress.downloadedBytes);
  const total = progress.totalBytes && progress.totalBytes > 0
    ? ` / ${formatDownloadBytes(progress.totalBytes)}`
    : '';
  const pct = typeof progress.percent === 'number'
    ? ` (${Math.round(progress.percent)}%)`
    : '';
  return `${phaseText} ${loaded}${total}${pct}`;
}

let trackedDownloadTaskId: string | null = null;

export async function downloadUpdateWithProgress(
  releaseTag: string,
  options?: { assetSize?: number | null; announceStart?: boolean },
): Promise<AppUpdateStatus> {
  const [
    { appUpdateAPI },
    { notificationService },
    { i18nService },
  ] = await Promise.all([
    import('@/infrastructure/api/service-api/AppUpdateAPI'),
    import('@/shared/notification-system'),
    import('@/infrastructure/i18n/core/I18nService'),
  ]);
  await i18nService.loadNamespace?.('settings/application');

  const initialTotal = options?.assetSize && options.assetSize > 0 ? options.assetSize : null;
  const initialProgress: DownloadProgressState = {
    phase: 'downloading',
    releaseTag,
    downloadedBytes: 0,
    totalBytes: initialTotal,
    percent: 0,
  };
  activeAppUpdateDownload.setState(initialProgress, true);

  let currentTaskId: string | null = null;
  const progressCtrl = typeof notificationService.progress === 'function'
    ? notificationService.progress({
        title: i18nService.t('settings/application:updates.title'),
        message: formatAppUpdateProgressLabel(initialProgress, (k, p) => i18nService.t(k, p)),
        initialProgress: 0,
        progressMode: 'percentage',
        cancellable: true,
        onCancel: () => {
          const id = currentTaskId ?? trackedDownloadTaskId;
          if (id && typeof appUpdateAPI.cancelDownload === 'function') {
            void appUpdateAPI.cancelDownload(id).catch(() => undefined);
          }
        },
      })
    : null;

  let startedNoticeId: string | null = null;
  if (options?.announceStart !== false && typeof notificationService.info === 'function') {
    const viewProgressLabel = i18nService.t('settings/application:updates.actions.viewProgress', {
      defaultValue: '查看进度',
    });
    const startedMessage = i18nService.t('settings/application:updates.messages.downloadStarted', {
      tag: releaseTag,
      defaultValue: `已开始下载更新 ${releaseTag}，可在「通知」中查看实时进度`,
    });
    startedNoticeId = notificationService.info(startedMessage, {
      title: i18nService.t('settings/application:updates.title'),
      duration: 5000,
      actions: typeof notificationService.toggleCenter === 'function'
        ? [{
            label: viewProgressLabel,
            variant: 'primary',
            onClick: () => notificationService.toggleCenter(true),
          }]
        : undefined,
    });
  }

  const applyProgress = (progress: DownloadProgressState) => {
    if (progress.taskId) {
      currentTaskId = progress.taskId;
      trackedDownloadTaskId = progress.taskId;
    }
    const mergedTotal = progress.totalBytes && progress.totalBytes > 0
      ? progress.totalBytes
      : initialTotal;
    const merged: DownloadProgressState = {
      ...progress,
      releaseTag: progress.releaseTag ?? releaseTag,
      totalBytes: mergedTotal,
    };
    if (isActiveDownloadPhase(merged.phase)) {
      activeAppUpdateDownload.setState(merged, true);
      const pct = typeof merged.percent === 'number'
        ? merged.percent
        : mergedTotal && mergedTotal > 0
          ? Math.round((merged.downloadedBytes / mergedTotal) * 100)
          : 0;
      progressCtrl?.update(
        pct,
        formatAppUpdateProgressLabel(merged, (k, p) => i18nService.t(k, p)),
      );
    } else {
      activeAppUpdateDownload.setState(null, true);
    }
  };

  let unlisten: (() => void) | undefined;
  if (typeof appUpdateAPI.onDownloadProgress === 'function') {
    try {
      unlisten = await appUpdateAPI.onDownloadProgress((progress) => {
        if (currentTaskId && progress.taskId && progress.taskId !== currentTaskId) return;
        applyProgress(progress);
      });
    } catch {
      // Event subscription is best-effort; final status still resolves from downloadUpdate().
    }
  }

  try {
    const result = await appUpdateAPI.downloadUpdate(releaseTag);
    if (result.download) {
      if (isActiveDownloadPhase(result.download.phase)) {
        applyProgress(result.download);
      } else {
        activeAppUpdateDownload.setState(null, true);
      }
    }
    if (startedNoticeId && typeof notificationService.dismiss === 'function') {
      notificationService.dismiss(startedNoticeId);
      startedNoticeId = null;
    }
    if (result.download?.error || result.download?.phase === 'error' || result.download?.phase === 'cancelled') {
      progressCtrl?.cancel();
    } else if (!updateDownloadInProgress(result)) {
      progressCtrl?.complete();
    }
    return result;
  } catch (error) {
    if (startedNoticeId && typeof notificationService.dismiss === 'function') {
      notificationService.dismiss(startedNoticeId);
      startedNoticeId = null;
    }
    activeAppUpdateDownload.setState(null, true);
    progressCtrl?.cancel();
    throw error;
  } finally {
    unlisten?.();
    if (!isActiveDownloadPhase(activeAppUpdateDownload.getState()?.phase)) {
      trackedDownloadTaskId = null;
    }
  }
}

async function checkAppUpdatesDefault(signal: AbortSignal): Promise<void> {
  if (pendingAppUpdateAction.getState() !== null || signal.aborted) return;
  retireUpdateNotice();
  const revision = updateRevision;
  const current = () => revision === updateRevision && !signal.aborted;
  const { isDesktopRuntime, isElectronRuntime } = await import('@/infrastructure/runtime');
  if (!isDesktopRuntime() || !current()) return;
  const { appUpdateAPI } = await import('@/infrastructure/api/service-api/AppUpdateAPI');
  let status = await appUpdateAPI.getStatus();
  if (!current()) return;

  if (!status.staged) {
    const { configManager } = await import('@/infrastructure/config/services/ConfigManager');
    const enabled = await configManager.getOptionalConfig<boolean>('app.auto_update');
    // A missing legacy setting defaults to on. A failed read never starts a network check.
    if (!current() || enabled === false) return;
    try {
      status = await appUpdateAPI.checkForUpdates();
    } catch {
      // Offline: manual checks still surface their own errors.
      return;
    }
  }

  if (!current() || (!status.staged && !(status.updateAvailable && status.latestRelease))) return;
  const [{ notificationService }, { i18nService }] = await Promise.all([
    import('@/shared/notification-system'),
    import('@/infrastructure/i18n/core/I18nService'),
  ]);
  await i18nService.loadNamespace('settings/application');
  if (!current()) return;

  function notify(
    type: 'success' | 'info', message: string, duration: number,
    matches: (latest: AppUpdateStatus) => boolean,
    action?: { kind: 'apply' | 'download'; label: string; run: () => Promise<void> },
  ): void {
    const owner = updateRevision;
    const id = notificationService[type](message, {
      title: i18nService.t('settings/application:updates.title'),
      duration,
      actions: action && [{
        label: action.label,
        variant: 'primary',
        onClick: async () => {
          if (owner !== updateRevision || signal.aborted) return;
          try {
            await runAppUpdateAction(action.kind, async () => {
              // The stage may also have changed outside this renderer.
              const latest = await appUpdateAPI.getStatus();
              if (matches(latest) && !updateDownloadInProgress(latest)) await action.run();
            });
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            notificationService.error(action.kind === 'apply'
              ? i18nService.t('settings/application:updates.messages.applyFailed', { detail })
              : i18nService.t('settings/application:updates.messages.downloadFailed', { detail }));
          }
        },
      }],
    });
    notice = { matches, dismiss: () => notificationService.dismiss(id) };
  }

  function notifyStaged(staged: StagedPackage, downloaded: boolean): void {
    const key = stagedUpdateKey(staged);
    const reveal = staged.applyMode === 'reveal-package';
    const message = reveal
      ? (staged.releaseTag
        ? i18nService.t('settings/application:updates.staged.githubTitle', { tag: staged.releaseTag })
        : i18nService.t('settings/application:updates.staged.localTitle'))
      : (downloaded
        ? i18nService.t('settings/application:updates.messages.downloadComplete')
        : i18nService.t('settings/application:updates.messages.stagedReady'));
    notify(downloaded ? 'success' : 'info', message, downloaded ? 0 : 12000,
      latest => stagedUpdateKey(latest.staged) === key, {
        kind: 'apply',
        label: manualStage({ staged }, isElectronRuntime()) ? i18nService.t('settings/application:updates.actions.openRelease') : reveal ? i18nService.t('common:file.reveal')
          : i18nService.t('settings/application:updates.actions.restartAndApply'),
        run: () => manualStage({ staged }, isElectronRuntime()) ? openUpdateRelease(status.repo, staged.releaseTag) : appUpdateAPI.applyStagedAndRestart(),
      });
  }

  // A package can become staged while the remote check is in flight.
  if (status.staged) {
    notifyStaged(status.staged, false);
    return;
  }
  const release = status.latestRelease;
  if (!release) return;
  notify('info', i18nService.t('settings/application:updates.messages.updateFound', { tag: release.tagName }),
    12000, latest => !latest.staged && latest.updateAvailable && latest.canSelfUpdate === status.canSelfUpdate
      && latest.latestRelease?.tagName === release.tagName && latest.latestRelease.assetName === release.assetName,
    status.canSelfUpdate && (!isElectronRuntime() || release.checksumsUrl) ? {
      kind: 'download',
      label: i18nService.t('settings/application:updates.actions.download', {
        size: `${Math.max(1, Math.round(release.assetSize / (1024 * 1024)))} MB`,
      }),
      run: async () => {
        const result = await downloadUpdateWithProgress(release.tagName, { assetSize: release.assetSize });
        if (result.download.error || result.download.phase === 'error') {
          throw new Error(result.download.error || i18nService.t('common:status.error'));
        }
        // Duplicate/in-flight downloads may resolve with a snapshot, not a completed package.
        if (!updateDownloadInProgress(result) && result.staged?.releaseTag === release.tagName) {
          notifyStaged(result.staged, true);
        }
      },
    } : { kind: 'download', label: i18nService.t('settings/application:updates.actions.openRelease'),
      run: () => openUpdateRelease(status.repo, release.tagName) });
}

export function scheduleDeferredStartupSystems(
  dependencies: DeferredStartupSystemsDependencies = {}
): BackgroundTaskHandle<void> {
  const scheduler = dependencies.scheduler ?? backgroundTaskScheduler;
  const logger = dependencies.log ?? log;
  const trace = dependencies.trace ?? startupTrace;
  const initializeIdeControl = dependencies.initializeIdeControl ?? initializeIdeControlDefault;
  const initializeMcpServers = dependencies.initializeMcpServers ?? initializeMcpServersDefault;
  const initializeAcpClients = dependencies.initializeAcpClients ?? initializeAcpClientsDefault;
  const preloadDeferredRenderers = dependencies.preloadDeferredRenderers ?? preloadDeferredRenderersDefault;
  const checkAppUpdates = dependencies.checkAppUpdates ?? checkAppUpdatesDefault;

  return scheduler.schedule(async signal => {
    if (signal.aborted) {
      return;
    }

    trace.markPhase('deferred_startup_systems_start');

    const runStep = async (name: string, step: () => Promise<void>) => {
      if (signal.aborted) {
        return;
      }
      try {
        await step();
        logger.debug('Deferred startup system initialized', { system: name });
      } catch (error) {
        logger.error('Deferred startup system failed', { system: name, error });
      }
    };

    await runStep('ide_control', initializeIdeControl);
    await runStep('mcp_servers', initializeMcpServers);
    await runStep('acp_clients', initializeAcpClients);
    await runStep('renderer_preloads', preloadDeferredRenderers);
    await runStep('app_updates', () => checkAppUpdates(signal));

    if (!signal.aborted) {
      trace.markPhase('deferred_startup_systems_end');
    }
  }, {
    idle: true,
    priority: 'low',
    inFlightKey: 'startup:deferred-systems',
  });
}
