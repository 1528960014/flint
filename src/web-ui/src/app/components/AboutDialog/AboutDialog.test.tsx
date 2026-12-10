// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { AboutDialog } from './AboutDialog';
import { createTestI18nT } from '@/test/i18nTestUtils';

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: createTestI18nT('common') }),
}));
vi.mock('@/infrastructure/api', () => ({ systemAPI: {} }));
vi.mock('@/infrastructure/runtime', () => ({ isDesktopRuntime: () => false }));

it('uses the generated product name and keeps the upstream license without upstream promotion', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('__VERSION_INFO__', {
    name: 'Flint', version: '1.0.12', buildDate: '2026-11-29T00:00:00Z',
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
    vi.unstubAllGlobals();
  }
});
