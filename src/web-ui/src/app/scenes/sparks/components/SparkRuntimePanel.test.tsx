/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MiniAppMeta } from '@/infrastructure/api/service-api/MiniAppAPI';
import type * as SparkRuntimeApiModule from '@/features/sparks-runtime/sparkRuntimeApi';
import { SparkRuntimePanel } from './SparkRuntimePanel';

const mocks = vi.hoisted(() => ({
  listSnapshots: vi.fn(),
  captureSnapshot: vi.fn(),
  rollbackSnapshot: vi.fn(),
  exportBundle: vi.fn(),
  save: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    formatDate: () => 'Nov 30, 2026, 10:00',
  }),
}));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => mocks }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: mocks.save }));
vi.mock('@/infrastructure/api/service-api/MiniAppPresentationAPI', () => ({
  hasLocalMiniAppPresentation: () => true,
}));
vi.mock('@/features/sparks-runtime/sparkRuntimeApi', async importOriginal => {
  const actual = await importOriginal<typeof SparkRuntimeApiModule>();
  return {
    ...actual,
    sparkRuntimeApi: {
      listSnapshots: mocks.listSnapshots,
      captureSnapshot: mocks.captureSnapshot,
      rollbackSnapshot: mocks.rollbackSnapshot,
      exportBundle: mocks.exportBundle,
    },
  };
});

const app: MiniAppMeta = {
  id: 'notes',
  name: 'Notes',
  description: 'Write notes',
  icon: 'box',
  category: 'utilities',
  tags: [],
  version: 2,
  permissions: {},
  created_at: 1,
  updated_at: 1,
};

const snapshot = {
  versionId: 'v1',
  sparkId: 'notes',
  revision: 1,
  reason: 'manual',
  contentHash: 'hash',
  createdAtMs: 1_800_000_000_000,
  fileCount: 4,
  totalBytes: 2048,
};

let root: Root;
let container: HTMLDivElement;
const render = () => act(async () => {
  root.render(<SparkRuntimePanel app={app} />);
});
const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  mocks.listSnapshots.mockResolvedValue([snapshot]);
  mocks.captureSnapshot.mockResolvedValue({ ...snapshot, versionId: 'v2', revision: 2 });
  mocks.rollbackSnapshot.mockResolvedValue({
    sparkId: 'notes',
    targetVersionId: 'v1',
    safetyVersionId: 'v2',
    restoredFiles: ['source/index.html'],
    removedFiles: [],
  });
  mocks.exportBundle.mockResolvedValue({
    archivePath: 'C:/tmp/notes.spark',
    archiveSha256: 'sha',
    manifest: {},
    fileCount: 4,
    totalBytes: 2048,
    strippedPaths: [],
    warnings: [],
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

describe('SparkRuntimePanel', () => {
  it('loads the snapshots for the mounted Spark', async () => {
    await render();

    expect(mocks.listSnapshots).toHaveBeenCalledExactlyOnceWith('notes');
    const row = byTestId('spark-snapshot-row-v1');
    expect(row?.textContent).toContain('runtime.revision');
    expect(row?.textContent).toContain('manual');
    expect(row?.textContent).toContain('runtime.snapshotMeta');
    expect(row?.textContent).toContain('Nov 30, 2026, 10:00');
  });

  it('captures a snapshot and reloads the list', async () => {
    await render();
    await act(async () => { byTestId('spark-snapshot-capture')!.click(); });

    expect(mocks.captureSnapshot).toHaveBeenCalledExactlyOnceWith('notes', 'manual');
    expect(mocks.listSnapshots).toHaveBeenCalledTimes(2);
    expect(mocks.success).toHaveBeenCalledWith('runtime.captureSucceeded');
  });

  it('rolls back only after confirmation and then reloads the list', async () => {
    await render();
    await act(async () => { byTestId('spark-snapshot-rollback-v1')!.click(); });

    expect(byTestId('spark-snapshot-rollback-confirm')).not.toBeNull();
    expect(mocks.rollbackSnapshot).not.toHaveBeenCalled();

    const confirm = [...document.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent === 'runtime.rollbackConfirm')!;
    await act(async () => { confirm.click(); });

    expect(mocks.rollbackSnapshot).toHaveBeenCalledExactlyOnceWith('notes', 'v1');
    expect(mocks.listSnapshots).toHaveBeenCalledTimes(2);
    expect(mocks.success).toHaveBeenCalledWith('runtime.rollbackSucceeded');
  });

  it('exports the Spark to the chosen .spark path', async () => {
    mocks.save.mockResolvedValue('C:/tmp/notes.spark');
    await render();
    await act(async () => { byTestId('spark-snapshot-export')!.click(); });

    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({
      defaultPath: 'notes.spark',
      filters: [{ name: 'runtime.bundleFilter', extensions: ['spark'] }],
    }));
    expect(mocks.exportBundle).toHaveBeenCalledWith(expect.objectContaining({
      sparkId: 'notes',
      archivePath: 'C:/tmp/notes.spark',
      entry: 'source/index.html',
      version: '2.0.0',
    }));
    expect(mocks.success).toHaveBeenCalledWith('runtime.exportSucceeded');
  });
});
