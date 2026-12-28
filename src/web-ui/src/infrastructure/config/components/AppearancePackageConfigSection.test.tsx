// @vitest-environment jsdom

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppearancePackageConfigSection } from './AppearancePackageConfigSection';

const selectAppearanceMock = vi.hoisted(() => vi.fn());
const appearanceStateMock = vi.hoisted(() => ({
  selectedAppearanceId: 'system',
  resolvedAppearanceId: 'flint-prism-alabaster',
  appearances: [
    { id: 'flint-prism-obsidian', name: 'Prism Obsidian', description: '', version: '1.0.0', mode: 'dark' as const, source: 'builtin' as const },
    { id: 'flint-prism-warm', name: 'Prism Warm', description: '', version: '1.0.0', mode: 'dark' as const, source: 'builtin' as const },
    { id: 'flint-prism-crystal', name: 'Prism Crystal', description: '', version: '1.0.0', mode: 'light' as const, source: 'builtin' as const },
    { id: 'flint-prism-alabaster', name: 'Prism Alabaster', description: '', version: '1.0.0', mode: 'light' as const, source: 'builtin' as const },
  ],
}));

vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/infrastructure/appearance', async importOriginal => ({
  ...await importOriginal<typeof import('@/infrastructure/appearance')>(),
  SYSTEM_APPEARANCE_ID: 'system',
  useAppearance: () => ({
    appearances: appearanceStateMock.appearances,
    selectedAppearanceId: appearanceStateMock.selectedAppearanceId,
    resolvedAppearanceId: appearanceStateMock.resolvedAppearanceId,
    initialized: true,
    status: 'ready',
    select: selectAppearanceMock,
  }),
}));

describe('AppearancePackageConfigSection', () => {
  beforeEach(() => {
    appearanceStateMock.selectedAppearanceId = 'system';
    appearanceStateMock.resolvedAppearanceId = 'flint-prism-alabaster';
    selectAppearanceMock.mockReset();
  });

  it('offers system + 4 Prism options in the built-in picker and an expandable JSON skin editor', () => {
    const html = renderToStaticMarkup(<AppearancePackageConfigSection />);

    expect(html).toContain('theme.nativeName');
    expect(html).toContain('data-testid="appearance-builtin-theme-select"');
    expect(html.match(/data-testid="appearance-builtin-theme-option"/g)).toHaveLength(5);
    expect(html).toContain('data-openbitfun-package-type="native"');
    expect(html).toContain('data-testid="appearance-temperature-pair-option"');
    expect(html).toContain('flintSkin.title');
    expect(html).not.toContain('flintSkin.apply');
  });

  it('renders the 4 Prism optical swatch cards and unified tuning controls', () => {
    appearanceStateMock.selectedAppearanceId = 'flint-prism-obsidian';

    const html = renderToStaticMarkup(<AppearancePackageConfigSection />);
    expect(html).toContain('data-testid="appearance-prism-swatches"');
    expect(html).toContain('data-appearance-id="flint-prism-obsidian"');
    expect(html).toContain('data-appearance-id="flint-prism-warm"');
    expect(html).toContain('data-appearance-id="flint-prism-crystal"');
    expect(html).toContain('data-appearance-id="flint-prism-alabaster"');
    expect(html).toContain('data-testid="appearance-prism-controls"');
    expect(html).toContain('data-prism-active="true"');
    expect(html).toContain('data-testid="prism-ambient-aura-toggle"');
    expect(html).toContain('data-testid="prism-reduced-blur-toggle"');
    expect(html).toContain('data-accent-tone="follow"');
    expect(html).toContain('data-accent-tone="cobalt"');
    expect(html).toContain('data-accent-tone="iris"');
    expect(html).toContain('data-accent-tone="amber"');
    expect(html).toContain('data-accent-tone="mono"');
  });

  it('falls back to the system option when a persisted package selection is unavailable', () => {
    appearanceStateMock.selectedAppearanceId = 'removed.appearance';
    const html = renderToStaticMarkup(<AppearancePackageConfigSection />);
    expect(html).toContain('data-testid="appearance-builtin-theme-select"');
  });
});
