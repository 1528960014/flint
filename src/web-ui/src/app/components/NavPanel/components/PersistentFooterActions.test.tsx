// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PersistentFooterActions from './PersistentFooterActions';

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
  i18nService: {
    t: (key: string) => key,
  },
}));

vi.mock('@/shared/utils/version', () => ({
  getVersionInfo: () => ({
    name: 'Flint',
    version: '1.0.12',
    buildDate: '2026-12-06T00:00:00.000Z',
    buildTimestamp: 0,
    isDev: false,
    buildEnv: 'production',
    releaseChannel: 'stable',
  }),
}));

vi.mock('@/infrastructure/services/runtime/desktopRuntime', () => ({
  isTauriDesktopRuntime: () => false,
}));

vi.mock('@/infrastructure/api/service-api/AppUpdateAPI', () => ({
  appUpdateAPI: {
    getStatus: vi.fn(),
    checkForUpdates: vi.fn(),
  },
}));

vi.mock('@/shared/notification-system', () => ({
  NotificationButton: () => null,
  notificationService: {
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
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
});
