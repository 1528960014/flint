import { beforeEach, expect, it, vi } from 'vitest';
import type { AppUpdateStatus } from '@/infrastructure/api/service-api/AppUpdateAPI';
import { notificationStore } from '@/shared/notification-system/store/NotificationStore';
import { activeAppUpdateDownload, downloadUpdateWithProgress, scheduleDeferredStartupSystems } from './deferredStartupSystems';
import type { DownloadProgressState } from '@/infrastructure/api/service-api/AppUpdateAPI';

const api = vi.hoisted(() => ({
  getStatus: vi.fn<() => Promise<AppUpdateStatus>>(),
  checkForUpdates: vi.fn<() => Promise<AppUpdateStatus>>(),
  downloadUpdate: vi.fn<(tag: string) => Promise<AppUpdateStatus>>(),
  cancelDownload: vi.fn<(taskId: string) => Promise<void>>(),
  onDownloadProgress: vi.fn<(cb: (progress: DownloadProgressState) => void) => Promise<() => void>>(),
  applyStagedAndRestart: vi.fn<() => Promise<void>>(),
}));
const getOptionalConfig = vi.hoisted(() => vi.fn<(key: string) => Promise<boolean>>());
vi.mock('@/infrastructure/runtime', () => ({ isDesktopRuntime: () => true, isElectronRuntime: () => false }));
vi.mock('@/infrastructure/api/service-api/AppUpdateAPI', () => ({ appUpdateAPI: api }));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({ configManager: { getOptionalConfig } }));
vi.mock('@/infrastructure/i18n/core/I18nService', () => ({
  i18nService: {
    loadNamespace: async () => {},
    t: (key: string, args?: { detail?: string }) => args?.detail ? `${key}: ${args.detail}` : key,
  },
}));
vi.mock('@/shared/notification-system', () => import('@/shared/notification-system/services/NotificationService'));

const idle: AppUpdateStatus = {
  currentVersion: '1.0.0', installDir: '/app', canSelfUpdate: true, repo: 'example/flint',
  updateAvailable: false, staged: null, latestRelease: null, download: { phase: 'idle', downloadedBytes: 0 },
};
const release = {
  tagName: 'v2.0.0', name: 'Flint 2', prerelease: false, body: '', htmlUrl: 'https://example.org/release',
  assetName: 'Flint-Preview.zip', assetSize: 256, assetUrl: 'https://example.org/update.zip',
};
const staged = {
  stageDir: '/app/staged', source: 'github', releaseTag: release.tagName,
  binarySha256: 'a'.repeat(64), binaryBytes: 256,
};

async function start() {
  const skip = async () => {};
  const log = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  await scheduleDeferredStartupSystems({
    initializeIdeControl: skip, initializeMcpServers: skip, initializeAcpClients: skip,
    preloadDeferredRenderers: skip, log,
  }).promise;
  expect(log.error).not.toHaveBeenCalled();
}

const active = () => notificationStore.getState().activeNotifications;

beforeEach(() => {
  vi.resetAllMocks();
  api.onDownloadProgress.mockResolvedValue(() => undefined);
  activeAppUpdateDownload.setState(null, true);
  notificationStore.clearActiveNotifications();
  notificationStore.clearHistory();
});

it.each([false, true])('skips remote checks when auto-update is off (locally staged: %s)', async hasStage => {
  getOptionalConfig.mockResolvedValue(false);
  api.getStatus.mockResolvedValue({ ...idle, staged: hasStage ? staged : null });

  await start();

  expect(api.getStatus).toHaveBeenCalled();
  expect(api.checkForUpdates).not.toHaveBeenCalled();
  expect(api.downloadUpdate).not.toHaveBeenCalled();
  if (hasStage) {
    expect(active()).toMatchObject([{
      type: 'info', message: 'settings/application:updates.messages.stagedReady',
      actions: [{ label: 'settings/application:updates.actions.restartAndApply' }],
    }]);
  } else {
    expect(getOptionalConfig).toHaveBeenCalledWith('app.auto_update');
    expect(active()).toHaveLength(0);
  }
});

it('reports a failed apply from the download-complete notification', async () => {
  getOptionalConfig.mockResolvedValue(true);
  let status = idle;
  api.getStatus.mockImplementation(async () => status);
  api.checkForUpdates.mockImplementation(async () => (
    status = { ...idle, latestRelease: release, updateAvailable: true }
  ));
  api.downloadUpdate.mockImplementation(async () => (
    status = { ...status, staged, download: { phase: 'ready', downloadedBytes: 256 } }
  ));
  api.applyStagedAndRestart.mockRejectedValue(new Error('Package is locked'));

  await start();
  const [found] = active();
  expect(found.message).toBe('settings/application:updates.messages.updateFound');
  await found.actions![0].onClick();
  expect(api.downloadUpdate).toHaveBeenCalledWith(release.tagName);

  const [ready] = active();
  expect(ready.message).toBe('settings/application:updates.messages.downloadComplete');
  await ready.actions![0].onClick();

  expect(api.applyStagedAndRestart).toHaveBeenCalledOnce();
  expect(active()).toMatchObject([{
    type: 'error', message: 'settings/application:updates.messages.applyFailed: Package is locked',
  }]);
});

it('tracks download progress in notification center and active download store', async () => {
  let emitProgress: ((p: DownloadProgressState) => void) | undefined;
  api.onDownloadProgress.mockImplementation(async cb => {
    emitProgress = cb;
    return () => { emitProgress = undefined; };
  });

  let resolveDownload!: (status: AppUpdateStatus) => void;
  api.downloadUpdate.mockImplementation(() => new Promise(resolve => { resolveDownload = resolve; }));

  const task = downloadUpdateWithProgress(release.tagName, { assetSize: 1000 });
  await vi.waitFor(() => {
    expect(active().some(n => n.variant === 'progress' && n.cancellable)).toBe(true);
    expect(emitProgress).toBeDefined();
  });
  expect(activeAppUpdateDownload.getState()?.phase).toBe('downloading');

  emitProgress?.({
    taskId: 't-1',
    phase: 'downloading',
    releaseTag: release.tagName,
    downloadedBytes: 420,
    totalBytes: 1000,
    percent: 42,
  });

  expect(activeAppUpdateDownload.getState()?.percent).toBe(42);
  expect(active().find(n => n.variant === 'progress')?.progress).toBe(42);

  resolveDownload({ ...idle, staged, download: { taskId: 't-1', phase: 'ready', downloadedBytes: 1000, totalBytes: 1000, percent: 100 } });
  await task;

  expect(activeAppUpdateDownload.getState()).toBeNull();
  expect(active().some(n => n.variant === 'progress')).toBe(false);
});
