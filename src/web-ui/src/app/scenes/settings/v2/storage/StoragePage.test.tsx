// @vitest-environment jsdom
import React, { act, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettingsStore } from '../../settingsStore';
import StoragePage from './StoragePage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  inspectConfigHealth: vi.fn(),
  exportConfig: vi.fn(),
  importConfig: vi.fn(),
  clearCache: vi.fn(),
  confirmDanger: vi.fn(),
  invoke: vi.fn(),
  getMemoryPaths: vi.fn(),
  getRuntimeLoggingInfo: vi.fn(),
  inspectSnapshots: vi.fn(),
  revealInExplorer: vi.fn(),
  notify: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('../../pages/data/configHealth', () => ({ inspectConfigHealth: mocks.inspectConfigHealth }));
vi.mock('../../pages/data/StorageSettingsPage', () => ({
  default: (p: { embedded?: boolean; hideDirectories?: boolean }) => (
    <div data-testid="snapshots-view" data-embedded={String(Boolean(p.embedded))} data-hide-dirs={String(Boolean(p.hideDirectories))}>
      <section className="openbitfun-config-page-section" />
    </div>
  ),
}));
vi.mock('../../pages/data/UsageStatisticsSettingsPage', () => ({
  default: (p: { embedded?: boolean }) => (
    <div data-testid="usage-view" data-embedded={String(Boolean(p.embedded))}>
      <section className="openbitfun-config-page-section" />
    </div>
  ),
}));
vi.mock('../../pages/data/ArchivedSessionsSettingsPage', () => ({
  default: (p: { embedded?: boolean }) => (
    <div data-testid="archived-view" data-embedded={String(Boolean(p.embedded))}>
      <section className="openbitfun-config-page-section" />
    </div>
  ),
}));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: {
    exportConfig: mocks.exportConfig,
    importConfig: mocks.importConfig,
    clearCache: mocks.clearCache,
  },
}));
vi.mock('@/infrastructure/confirm-dialog', () => ({ confirmDanger: mocks.confirmDanger }));
vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({ api: { invoke: mocks.invoke } }));
vi.mock('@/infrastructure/api/service-api/AgentAPI', () => ({ agentAPI: { getMemoryPaths: mocks.getMemoryPaths } }));
vi.mock('@/infrastructure/api/service-api/ConfigAPI', () => ({ configAPI: { getRuntimeLoggingInfo: mocks.getRuntimeLoggingInfo } }));
vi.mock('@/infrastructure/api/service-api/SnapshotStorageAPI', () => ({ snapshotStorageAPI: { inspect: mocks.inspectSnapshots } }));
vi.mock('@/infrastructure/api/service-api/WorkspaceAPI', () => ({ workspaceAPI: { revealInExplorer: mocks.revealInExplorer } }));
vi.mock('@/infrastructure/runtime', () => ({ isDesktopRuntime: () => true }));
vi.mock('@/infrastructure/i18n', () => ({ i18nService: { formatNumber: (v: number) => String(Math.round(v * 10) / 10) } }));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => mocks.notify }));
vi.mock('@/shared/utils/logger', () => ({ createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) }));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }) };
});
vi.mock('@openbitfun/ui', () => {
  const wrap = ({ children }: PropsWithChildren) => <>{children}</>;
  return {
    Button: ({ children, onClick, disabled }: React.ComponentProps<'button'>) => (
      <button type="button" disabled={disabled} onClick={onClick}>{children}</button>
    ),
    StatusPill: ({ children }: PropsWithChildren) => <span data-pill>{children}</span>,
    Tooltip: wrap,
  };
});

async function flush() {
  for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
}

describe('Settings v2 StoragePage redesign', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsStore.getState().openDestination({ pageId: 'data.storage' }, 'instant', { hub: true });
    mocks.inspectConfigHealth.mockResolvedValue({
      revision: 12,
      file: { ok: true, issues: [] },
      runtime: { ok: true, issues: [{ severity: 'warning', path: 'ai.max_rounds', message: 'high' }] },
    });
    mocks.exportConfig.mockResolvedValue({ version: 1 });
    mocks.confirmDanger.mockResolvedValue(true);
    mocks.invoke.mockResolvedValue({ backupPath: '/backups/safe.json' });
    mocks.getMemoryPaths.mockResolvedValue({ memoriesRootDir: '/data/.flint/memory' });
    mocks.getRuntimeLoggingInfo.mockResolvedValue({ sessionLogDir: '/data/.flint/logs' });
    mocks.inspectSnapshots.mockResolvedValue({ totalBytes: 2 * 1024 * 1024 });
    mocks.revealInExplorer.mockResolvedValue(undefined);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('renders 3 crisp top-level .sv-card groups with snapshot summary and directory reveal', async () => {
    await act(async () => { root.render(<StoragePage navigationRequestId={1} />); });
    await flush();
    expect(host.querySelectorAll('.sv-group')).toHaveLength(3);
    expect(host.querySelectorAll('h1')).toHaveLength(1);
    expect(host.querySelector('.sv-card .openbitfun-config-page-section')).toBeNull();
    expect(host.querySelector('[data-drill="data.snapshots"]')?.textContent).toContain('2 MiB');
    expect(host.querySelector('[data-setting-row="data.memoryDir"]')?.textContent).toContain('/data/.flint/memory');
    expect(host.querySelector('[data-setting-row="data.logDir"]')?.textContent).toContain('/data/.flint/logs');

    const openBtn = host.querySelector<HTMLButtonElement>('[data-setting-row="data.memoryDir"] button')!;
    await act(async () => { openBtn.click(); });
    await flush();
    expect(mocks.revealInExplorer).toHaveBeenCalledWith('/data/.flint/memory');
  });

  it('drills into snapshots, usage, and archived-sessions subpages and pops on Escape', async () => {
    await act(async () => { root.render(<StoragePage navigationRequestId={1} />); });
    await flush();

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-drill="data.snapshots"]')!.click(); });
    await flush();
    const snap = host.querySelector('[data-testid="snapshots-view"]')!;
    expect(snap.getAttribute('data-embedded')).toBe('true');
    expect(snap.getAttribute('data-hide-dirs')).toBe('true');
    expect(host.querySelector('.sv-card .openbitfun-config-page-section')).toBeNull();
    expect(host.querySelectorAll('h1')).toHaveLength(1);

    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    await flush();
    expect(host.querySelector('[data-testid="storage-settings-v2"]')).toBeTruthy();

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-drill="data.usage"]')!.click(); });
    await flush();
    expect(host.querySelector('[data-testid="usage-view"]')?.getAttribute('data-embedded')).toBe('true');

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-settings-back]')!.click(); });
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-drill="data.archived"]')!.click(); });
    await flush();
    expect(host.querySelector('[data-testid="archived-view"]')?.getAttribute('data-embedded')).toBe('true');
  });

  it('runs Wave 3 health check, safe backup reset receipt check, and cancels safely', async () => {
    await act(async () => { root.render(<StoragePage navigationRequestId={1} />); });
    await flush();

    const checkBtns = Array.from(host.querySelectorAll('button')).filter(b => b.textContent?.includes('立即校验'));
    expect(checkBtns).toHaveLength(1);
    await act(async () => { checkBtns[0].click(); });
    await flush();
    expect(mocks.inspectConfigHealth).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('rev 12');
    expect(host.textContent).toContain('ai.max_rounds: high');

    mocks.confirmDanger.mockResolvedValueOnce(false);
    const resetBtn = host.querySelector<HTMLButtonElement>('[data-setting-row="backup.reset"] button')!;
    await act(async () => { resetBtn.click(); });
    await flush();
    expect(mocks.invoke).not.toHaveBeenCalled();

    mocks.confirmDanger.mockResolvedValueOnce(true);
    await act(async () => { resetBtn.click(); });
    await flush();
    expect(mocks.invoke).toHaveBeenCalledWith('reset_config_with_backup', { request: {} }, { retries: 0 });
    expect(mocks.notify.success).toHaveBeenCalledWith(expect.stringContaining('/backups/safe.json'));
  });
});
