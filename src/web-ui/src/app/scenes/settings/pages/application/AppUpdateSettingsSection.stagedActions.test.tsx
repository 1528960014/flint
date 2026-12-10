// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { scheduleDeferredStartupSystems } from '@/app/startup/deferredStartupSystems';
import type { AppUpdateStatus } from '@/infrastructure/api/service-api/AppUpdateAPI';
import { notificationStore } from '@/shared/notification-system/store/NotificationStore';
import { AppUpdateSettingsSection } from './AppUpdateSettingsSection';

const api = vi.hoisted(() => ({
  getStatus: vi.fn<() => Promise<AppUpdateStatus>>(),
  applyStagedAndRestart: vi.fn<() => Promise<void>>(),
  discardStaged: vi.fn<() => Promise<AppUpdateStatus>>(),
  onDownloadProgress: async () => () => {},
}));
const t = vi.hoisted(() => (key: string, args?: { detail?: string }) => args?.detail ? `${key}: ${args.detail}` : key);
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }));
vi.mock('@/infrastructure/i18n/core/I18nService', () => ({ i18nService: { t, loadNamespace: async () => {} } }));
vi.mock('@/infrastructure/runtime', () => ({ isDesktopRuntime: () => true, isElectronRuntime: () => false }));
vi.mock('@/infrastructure/api/service-api/AppUpdateAPI', () => ({ appUpdateAPI: api }));
vi.mock('@/infrastructure/api/service-api/SystemAPI', () => ({ systemAPI: { openExternal: vi.fn() } }));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({ configManager: { getOptionalConfig: async () => false } }));
vi.mock('@/shared/notification-system', () => import('@/shared/notification-system/services/NotificationService'));

const staged: AppUpdateStatus = {
  currentVersion: '1.0.0', installDir: '/app', canSelfUpdate: true, repo: 'example/flint',
  updateAvailable: true, download: { phase: 'ready', downloadedBytes: 256 },
  staged: { stageDir: '/app/staged', source: 'local', binarySha256: 'a'.repeat(64), binaryBytes: 256 },
};

let container: HTMLDivElement;
let root: Root;

function button(label: string) {
  const match = Array.from(container.querySelectorAll('button')).find(el => el.textContent?.trim() === label);
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  notificationStore.clearActiveNotifications();
  notificationStore.clearHistory();
  vi.unstubAllGlobals();
});

it('shows the apply error and leaves the staged package available for retry', async () => {
  api.getStatus.mockResolvedValue(staged);
  api.applyStagedAndRestart.mockRejectedValue(new Error('Installer is busy'));

  await act(async () => root.render(<AppUpdateSettingsSection />));
  await act(async () => button('updates.actions.restartAndApply').click());

  expect(api.applyStagedAndRestart).toHaveBeenCalledOnce();
  expect(container.textContent).toContain('updates.messages.applyFailed: Installer is busy');
  expect(button('updates.actions.restartAndApply').disabled).toBe(false);
});

it('invalidates the startup apply action when the user discards the package in settings', async () => {
  let hostStatus = staged;
  api.getStatus.mockImplementation(async () => hostStatus);
  api.discardStaged.mockImplementation(async () => {
    hostStatus = { ...staged, staged: null, updateAvailable: false, download: { phase: 'idle', downloadedBytes: 0 } };
    return hostStatus;
  });
  const skip = async () => {};
  await scheduleDeferredStartupSystems({
    initializeIdeControl: skip, initializeMcpServers: skip, initializeAcpClients: skip, preloadDeferredRenderers: skip,
  }).promise;
  const [notice] = notificationStore.getState().activeNotifications;
  const apply = notice.actions![0];
  expect(apply.label).toBe('settings/application:updates.actions.restartAndApply');

  const activeIds = () => notificationStore.getState().activeNotifications.map(item => item.id);
  await act(async () => root.render(<AppUpdateSettingsSection />));
  expect(activeIds()).toContain(notice.id);
  await act(async () => button('updates.actions.discard').click());

  expect(api.discardStaged).toHaveBeenCalledOnce();
  expect(container.querySelector('[data-testid="staged-update-card"]')).toBeNull();
  expect(container.textContent).toContain('updates.messages.stagedDiscarded');
  expect(activeIds()).not.toContain(notice.id);

  // An old host can stage an identical package again, with no new tag or timestamp.
  // Even a matching getStatus() must not give this retired callback authority to apply it.
  hostStatus = staged;
  await act(async () => { await apply.onClick(); });
  expect(api.applyStagedAndRestart).not.toHaveBeenCalled();
});
