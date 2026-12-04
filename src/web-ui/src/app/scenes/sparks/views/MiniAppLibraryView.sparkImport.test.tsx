/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MiniAppMeta } from '@/infrastructure/api/service-api/MiniAppAPI';
import { useMiniAppStore } from '../miniAppStore';
import MiniAppLibraryView from './MiniAppLibraryView';

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  inspectBundle: vi.fn(),
  importBundle: vi.fn(),
  listSnapshots: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  listMiniApps: vi.fn(),
  workerListRunning: vi.fn(),
  openApp: vi.fn(),
  createMiniApp: vi.fn(),
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    currentLanguage: 'en-US',
    formatNumber: String,
    formatDate: () => 'date',
  }),
}));
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useCurrentWorkspace: () => ({ workspace: {}, workspacePath: '/project' }),
}));
vi.mock('@/shared/types', () => ({ isRemoteWorkspace: () => false }));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => mocks }));
vi.mock('@/app/hooks/useSceneManager', () => ({
  useSceneManager: () => ({ openTabs: [], closeScene: vi.fn() }),
}));
vi.mock('@/app/hooks/useGallerySceneAutoRefresh', () => ({
  useGallerySceneAutoRefresh: () => {},
}));
vi.mock('../hooks/useMiniAppActivity', () => ({ useMiniAppActivity: () => [] }));
vi.mock('../hooks/useMiniAppCreation', () => ({
  useMiniAppCreation: () => ({ creating: false, createMiniApp: mocks.createMiniApp }),
}));
vi.mock('../hooks/useMiniAppLaunch', () => ({
  useMiniAppLaunch: () => ({ supported: true, busyAppIds: [], openApp: mocks.openApp }),
}));
vi.mock('../components/MiniAppSystemAppActions', () => ({ MiniAppSystemAppActions: () => null }));
vi.mock('@/shared/utils/motionPreference', () => ({ getInteractionMotion: () => 'none' }));
vi.mock('@/infrastructure/api/service-api/MiniAppAPI', () => ({ miniAppAPI: mocks }));
vi.mock('@/infrastructure/api/service-api/MiniAppPresentationAPI', () => ({
  hasLocalMiniAppPresentation: () => true,
  miniAppPresentationAPI: { install: vi.fn() },
}));
vi.mock('../utils/miniAppSystemIcon', () => ({ renderMiniAppSystemIcon: () => '<svg />' }));
vi.mock('@/infrastructure/api/service-api/SystemAPI', () => ({ systemAPI: {} }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: mocks.open }));
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(vi.fn()) }),
}));
vi.mock('@/features/sparks-runtime/sparkRuntimeApi', () => ({
  sparkRuntimeApi: {
    inspectBundle: mocks.inspectBundle,
    importBundle: mocks.importBundle,
    listSnapshots: mocks.listSnapshots,
  },
}));

const installedApp: MiniAppMeta = {
  id: 'notes',
  name: 'Notes',
  description: 'Write notes',
  icon: 'box',
  category: 'utilities',
  tags: [],
  version: 1,
  permissions: {},
  created_at: 1,
  updated_at: 1,
};

const importedApp: MiniAppMeta = {
  ...installedApp,
  id: 'imported',
  name: 'Imported Spark',
  version: 2,
};

const inspection = {
  reviewId: 'review-1',
  review: {
    archivePath: 'C:/tmp/imported.spark',
    archiveSha256: 'a'.repeat(64),
    manifest: {
      formatVersion: 1,
      kind: 'spark',
      id: 'imported',
      name: 'Imported Spark',
      version: '2.0.0',
      entry: 'source/index.html',
      permissions: ['fs', 'net'],
    },
    files: [
      { path: 'manifest.json', bytes: 100, mode: 420 },
      { path: 'source/index.html', bytes: 900, mode: 420 },
    ],
    totalBytes: 1000,
    permissions: [
      { permission: 'fs', description: 'Read and write files in the Spark workspace' },
      { permission: 'net', description: 'Make network requests' },
    ],
    warnings: [],
    requiresPermissionApproval: true,
  },
};

let root: Root;
let container: HTMLDivElement;
const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = async (turns = 12) => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};
const clickAndFlush = (element: HTMLElement) => act(async () => {
  element.click();
  await flush();
});
const render = () => act(async () => {
  root.render(<MiniAppLibraryView />);
});

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  mocks.open.mockResolvedValue('C:/tmp/imported.spark');
  mocks.inspectBundle.mockResolvedValue(inspection);
  mocks.importBundle.mockResolvedValue({
    sparkId: 'imported',
    installPath: '/sparks/imported',
    archiveSha256: 'a'.repeat(64),
    files: ['manifest.json', 'source/index.html'],
    permissions: ['fs', 'net'],
  });
  mocks.listSnapshots.mockResolvedValue([]);
  mocks.listMiniApps.mockResolvedValue([installedApp, importedApp]);
  mocks.workerListRunning.mockResolvedValue([]);
  useMiniAppStore.setState({
    apps: [installedApp],
    loading: false,
    customizingAppIds: [],
    runningWorkerIds: [],
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

describe('MiniAppLibraryView .spark import', () => {
  it('reviews every declared permission before importing', async () => {
    await render();

    await clickAndFlush(byTestId('miniapp-import-action')!);
    await clickAndFlush(byTestId('miniapp-import-spark-action')!);

    expect(mocks.open).toHaveBeenCalledWith(expect.objectContaining({
      multiple: false,
      filters: [{ name: 'bundleImport.fileFilter', extensions: ['spark'] }],
    }));
    expect(mocks.inspectBundle).toHaveBeenCalledExactlyOnceWith('C:/tmp/imported.spark');
    expect(byTestId('spark-import-dialog')).not.toBeNull();
    expect(byTestId('spark-import-permission-fs')?.textContent).toContain('Read and write files');
    expect(byTestId('spark-import-permission-net')?.textContent).toContain('Make network requests');
    expect(mocks.importBundle).not.toHaveBeenCalled();
  });

  it('imports all reviewed permissions, refreshes the library, and opens the result', async () => {
    await render();

    await clickAndFlush(byTestId('miniapp-import-action')!);
    await clickAndFlush(byTestId('miniapp-import-spark-action')!);
    await clickAndFlush(byTestId('spark-import-confirm')!);

    expect(mocks.importBundle).toHaveBeenCalledExactlyOnceWith('review-1', ['fs', 'net']);
    expect(mocks.listMiniApps).toHaveBeenCalledOnce();
    expect(mocks.success).toHaveBeenCalledWith('bundleImport.imported');
    expect(byTestId('miniapp-detail-page')?.textContent).toContain('Imported Spark');
  });
});
