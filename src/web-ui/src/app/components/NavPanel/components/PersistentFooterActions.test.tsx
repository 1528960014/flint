// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PersistentFooterActions from './PersistentFooterActions';
import { activeAppUpdateDownload } from '@/app/startup/deferredStartupSystems';
import type { VersionInfo } from '@/shared/types/version';

const mockGetVersionInfo = vi.fn<() => VersionInfo>();
const mockIsDesktopRuntime = vi.fn<() => boolean>(() => false);
const mockGetAppVersion = vi.fn<() => Promise<string>>();
const mockGetUpdateStatus = vi.fn();

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
  i18nService: {
    t: (key: string) => key,
  },
}));

vi.mock('@/shared/utils/version', async () => {
  const actual = await vi.importActual<typeof import('@/shared/utils/version')>('@/shared/utils/version');
  return {
    ...actual,
    getVersionInfo: () => mockGetVersionInfo(),
  };
});

vi.mock('@/infrastructure/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/runtime')>();
  return {
    ...actual,
    isDesktopRuntime: () => mockIsDesktopRuntime(),
    isElectronRuntime: () => false,
  };
});

vi.mock('@/infrastructure/api/service-api/SystemAPI', () => ({
  systemAPI: {
    getAppVersion: () => mockGetAppVersion(),
  },
}));

vi.mock('@/infrastructure/api/service-api/AppUpdateAPI', () => ({
  appUpdateAPI: {
    getStatus: () => mockGetUpdateStatus(),
    checkForUpdates: vi.fn(),
  },
}));

const mockToggleCenter = vi.fn();
vi.mock('@/shared/notification-system', () => ({
  NotificationButton: () => null,
  notificationService: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
    toggleCenter: (open?: boolean) => mockToggleCenter(open),
  },
}));

vi.mock('@/app/hooks/useToolbarMode', () => ({
  useToolbarMode: () => ({
    enableToolbarMode: vi.fn(),
  }),
}));

vi.mock('@/app/global-search/productActionActivator', () => ({
  activateProductAction: vi.fn(),
}));

vi.mock('@/shared/utils/useAnchoredPopoverPosition', () => ({
  useAnchoredPopoverPosition: () => ({ top: 120, left: 16 }),
}));

vi.mock('./ThemeQuickSwitcher', () => ({
  default: () => <div data-testid="mock-theme-quick-switcher" />,
}));

describe('PersistentFooterActions', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mockGetVersionInfo.mockReturnValue({
      name: 'Flint',
      version: '1.0.12',
      buildDate: '2026-12-06T00:00:00.000Z',
      buildTimestamp: Date.parse('2026-12-06T00:00:00.000Z'),
      isDev: false,
      buildEnv: 'production',
      releaseChannel: 'stable',
    });
    mockIsDesktopRuntime.mockReturnValue(false);
    mockGetAppVersion.mockReset();
    mockGetUpdateStatus.mockReset();
    mockToggleCenter.mockReset();
    activeAppUpdateDownload.setState(null, true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.body.innerHTML = '';
  });

  it('keeps the sidebar footer free of version text and shows split pure digits inside the More menu', async () => {
    await act(async () => {
      root.render(<PersistentFooterActions />);
    });

    const footer = document.querySelector('[data-openbitfun-part="footer"]');
    expect(footer).not.toBeNull();
    expect(footer?.textContent?.trim()).toBe('');
    expect(document.querySelector('.openbitfun-nav-panel__footer-brand')).toBeNull();

    const moreBtn = document.querySelector<HTMLButtonElement>('[data-testid="nav-footer-settings-item"]');
    expect(moreBtn).not.toBeNull();

    await act(async () => {
      moreBtn!.click();
    });

    const versionItem = document.querySelector<HTMLButtonElement>('[data-testid="nav-settings-version-item"]');
    expect(versionItem).not.toBeNull();
    expect(versionItem?.getAttribute('aria-label')).toMatch(/1\.0\.12$/);
    expect(versionItem?.getAttribute('aria-label')).not.toContain('v1.0.12');
    expect(versionItem?.querySelector('.openbitfun-nav-panel__footer-menu-version-major')?.textContent).toBe('1.0');
    expect(versionItem?.querySelector('.openbitfun-nav-panel__footer-menu-version-patch')?.textContent).toBe('.12');

    const onShowAbout = vi.fn();
    window.addEventListener('nav:show-about', onShowAbout);
    await act(async () => {
      versionItem!.click();
    });
    window.removeEventListener('nav:show-about', onShowAbout);
    expect(onShowAbout).toHaveBeenCalledTimes(1);
  });

  it('merges desktop systemAPI.getAppVersion() so the menu never gets stuck on 0.0.0', async () => {
    mockGetVersionInfo.mockReturnValue({
      name: 'Flint',
      version: '0.0.0',
      buildDate: '',
      buildTimestamp: 0,
      isDev: false,
      buildEnv: 'production',
      releaseChannel: 'stable',
    });
    mockIsDesktopRuntime.mockReturnValue(true);
    mockGetAppVersion.mockResolvedValue('1.1.0');
    mockGetUpdateStatus.mockResolvedValue({
      currentVersion: '1.1.0',
      installDir: '/app',
      canSelfUpdate: false,
      repo: 'YunMengXue42/flint',
      updateAvailable: false,
      download: { phase: 'idle', downloadedBytes: 0 },
    });

    await act(async () => {
      root.render(<PersistentFooterActions />);
    });

    const moreBtn = document.querySelector<HTMLButtonElement>('[data-testid="nav-footer-settings-item"]');
    await act(async () => {
      moreBtn!.click();
    });

    const versionItem = document.querySelector<HTMLButtonElement>('[data-testid="nav-settings-version-item"]');
    expect(mockGetAppVersion).toHaveBeenCalledTimes(1);
    expect(versionItem?.getAttribute('aria-label')).toMatch(/1\.1\.0$/);
    expect(versionItem?.querySelector('.openbitfun-nav-panel__footer-menu-version-major')?.textContent).toBe('1.1');
    expect(versionItem?.querySelector('.openbitfun-nav-panel__footer-menu-version-patch')?.textContent).toBe('.0');
  });

  it('falls back to appUpdateAPI currentVersion when systemAPI.getAppVersion() fails', async () => {
    mockGetVersionInfo.mockReturnValue({
      name: 'Flint',
      version: '0.0.0',
      buildDate: '',
      buildTimestamp: 0,
      isDev: false,
      buildEnv: 'production',
      releaseChannel: 'stable',
    });
    mockIsDesktopRuntime.mockReturnValue(true);
    mockGetAppVersion.mockRejectedValue(new Error('ipc unavailable'));
    mockGetUpdateStatus.mockResolvedValue({
      currentVersion: '1.1.0',
      installDir: '/app',
      canSelfUpdate: false,
      repo: 'YunMengXue42/flint',
      updateAvailable: false,
      download: { phase: 'idle', downloadedBytes: 0 },
    });

    await act(async () => {
      root.render(<PersistentFooterActions />);
    });

    const moreBtn = document.querySelector<HTMLButtonElement>('[data-testid="nav-footer-settings-item"]');
    await act(async () => {
      moreBtn!.click();
    });

    const versionItem = document.querySelector<HTMLButtonElement>('[data-testid="nav-settings-version-item"]');
    expect(versionItem?.getAttribute('aria-label')).toMatch(/1\.1\.0$/);
    expect(versionItem?.querySelector('.openbitfun-nav-panel__footer-menu-version-major')?.textContent).toBe('1.1');
    expect(versionItem?.querySelector('.openbitfun-nav-panel__footer-menu-version-patch')?.textContent).toBe('.0');
  });

  it('shows active update download percentage inside the More menu and opens Notification Center on click', async () => {
    mockIsDesktopRuntime.mockReturnValue(true);
    mockGetAppVersion.mockResolvedValue('1.2.0');
    const downloading = {
      taskId: 'task-1',
      phase: 'downloading' as const,
      releaseTag: 'v1.2.0-preview.20261219-1',
      downloadedBytes: 45_000_000,
      totalBytes: 180_000_000,
      percent: 25,
    };
    mockGetUpdateStatus.mockResolvedValue({
      currentVersion: '1.2.0',
      installDir: '/app',
      canSelfUpdate: true,
      repo: 'YunMengXue42/flint',
      updateAvailable: true,
      download: downloading,
    });
    activeAppUpdateDownload.setState(downloading, true);

    await act(async () => {
      root.render(<PersistentFooterActions />);
    });

    const moreBtn = document.querySelector<HTMLButtonElement>('[data-testid="nav-footer-settings-item"]');
    await act(async () => {
      moreBtn!.click();
    });

    const checkItem = document.querySelector<HTMLElement>('[data-testid="nav-settings-check-updates-item"]');
    expect(checkItem).not.toBeNull();
    expect(checkItem?.textContent).toContain('25%');

    await act(async () => {
      checkItem!.click();
    });
    expect(mockToggleCenter).toHaveBeenCalledWith(true);
  });
});
