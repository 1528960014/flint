// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AboutDialog } from './AboutDialog';
import { createTestI18nT } from '@/test/i18nTestUtils';
import { resetVersionInfoCacheForTests } from '@/shared/utils/version';

const mockGetAppVersion = vi.fn<() => Promise<string>>();
const mockIsDesktopRuntime = vi.fn<() => boolean>(() => false);

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: createTestI18nT('common') }),
}));
vi.mock('@/infrastructure/api', () => ({
  systemAPI: {
    getAppVersion: () => mockGetAppVersion(),
  },
}));
vi.mock('@/infrastructure/runtime', () => ({
  isDesktopRuntime: () => mockIsDesktopRuntime(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  mockGetAppVersion.mockReset();
  mockIsDesktopRuntime.mockReset();
  mockIsDesktopRuntime.mockReturnValue(false);
  resetVersionInfoCacheForTests();
  document.body.innerHTML = '';
});

describe('AboutDialog', () => {
  it('uses the generated product name and keeps the upstream license without upstream promotion', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('__VERSION_INFO__', {
      name: 'Flint',
      version: '1.0.12',
      buildDate: '2026-11-29T00:00:00Z',
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      act(() => root.render(<AboutDialog isOpen onClose={vi.fn()} />));
      const dialog = document.querySelector('[data-testid="about-dialog-modal"]');
      expect(dialog?.querySelector('[data-openbitfun-part="title"]')?.textContent).toBe('Flint');
      expect(dialog?.querySelector('[data-testid="about-license-value"]')?.textContent).toBe('MIT License');
      expect(dialog?.querySelector('[data-openbitfun-part="copyright"]')?.textContent).toContain('Flint');
      expect(dialog?.textContent).not.toContain('OpenBitFun');
      expect(dialog?.querySelector('[data-testid="about-github-star"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('merges native desktop version while preserving build date, commit, and branch metadata', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('__VERSION_INFO__', {
      name: 'Flint',
      version: '1.1.0',
      buildDate: '2026-12-18T05:10:00.000Z',
      buildTimestamp: Date.parse('2026-12-18T05:10:00.000Z'),
      gitCommit: 'a1b2c3d',
      gitBranch: 'main',
      buildEnv: 'production',
      releaseChannel: 'stable',
      isDev: false,
    });
    mockIsDesktopRuntime.mockReturnValue(true);
    mockGetAppVersion.mockResolvedValue('1.1.0');

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<AboutDialog isOpen onClose={vi.fn()} />);
      });
      const dialog = document.querySelector('[data-testid="about-dialog-modal"]');
      expect(dialog?.querySelector('[data-testid="about-version-value"]')?.textContent).toContain('1.1.0');
      expect(dialog?.querySelector('[data-testid="about-build-date-value"]')?.textContent).toContain('2026');
      expect(dialog?.querySelector('[data-testid="about-build-date-value"]')?.textContent).not.toContain('1970');
      expect(dialog?.querySelector('[data-testid="about-commit-value"]')?.textContent).toBe('a1b2c3d');
      expect(dialog?.querySelector('[data-testid="about-branch-value"]')?.textContent).toBe('main');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('falls back to bundled build metadata when window.__VERSION_INFO__ is absent', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('__VERSION_INFO__', undefined);
    resetVersionInfoCacheForTests();

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      act(() => root.render(<AboutDialog isOpen onClose={vi.fn()} />));
      const dialog = document.querySelector('[data-testid="about-dialog-modal"]');
      const versionText = dialog?.querySelector('[data-testid="about-version-value"]')?.textContent ?? '';
      const buildDateText = dialog?.querySelector('[data-testid="about-build-date-value"]')?.textContent ?? '';
      expect(versionText).not.toContain('0.0.0');
      expect(buildDateText).not.toContain('1970');
      expect(buildDateText).not.toBe('—');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('degrades Epoch 0 buildDate and empty commit/branch cleanly to em dash', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('__VERSION_INFO__', {
      name: 'Flint',
      version: '1.1.0',
      buildDate: new Date(0).toISOString(),
      buildTimestamp: 0,
      gitCommit: '   ',
      gitBranch: '',
      buildEnv: 'production',
      releaseChannel: 'stable',
      isDev: false,
    });
    resetVersionInfoCacheForTests();

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      act(() => root.render(<AboutDialog isOpen onClose={vi.fn()} />));
      const dialog = document.querySelector('[data-testid="about-dialog-modal"]');
      expect(dialog?.querySelector('[data-testid="about-build-date-value"]')?.textContent).toBe('—');
      expect(dialog?.querySelector('[data-testid="about-commit-value"]')?.textContent).toBe('—');
      expect(dialog?.querySelector('[data-testid="about-branch-value"]')?.textContent).toBe('—');
      expect(dialog?.querySelector('[data-openbitfun-part="copyButton"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
