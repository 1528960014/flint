// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeQuickSwitcher } from './ThemeQuickSwitcher';

const selectMock = vi.hoisted(() => vi.fn());
const setAmbientAuraMock = vi.hoisted(() => vi.fn());
const setAccentToneMock = vi.hoisted(() => vi.fn());
const setPreferredTemperatureMock = vi.hoisted(() => vi.fn());
const activateProductActionMock = vi.hoisted(() => vi.fn());

const appearanceStateMock = vi.hoisted(() => ({
  selectedAppearanceId: 'flint-prism-obsidian',
  resolvedAppearanceId: 'flint-prism-obsidian',
  appearances: [
    { id: 'flint-prism-obsidian', name: 'Prism Obsidian', description: '', version: '1.0.0', mode: 'dark' as const, source: 'builtin' as const },
    { id: 'flint-prism-warm', name: 'Prism Warm', description: '', version: '1.0.0', mode: 'dark' as const, source: 'builtin' as const },
    { id: 'flint-prism-crystal', name: 'Prism Crystal', description: '', version: '1.0.0', mode: 'light' as const, source: 'builtin' as const },
    { id: 'flint-prism-alabaster', name: 'Prism Alabaster', description: '', version: '1.0.0', mode: 'light' as const, source: 'builtin' as const },
  ],
}));

const prismPrefsMock = vi.hoisted(() => ({
  ambientAura: true,
  accentTone: 'follow' as 'follow' | 'cobalt' | 'iris' | 'amber' | 'mono',
  preferredTemperature: 'warm' as 'cool' | 'warm',
}));

vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
}));

vi.mock('@/infrastructure/appearance', async importOriginal => ({
  ...await importOriginal<typeof import('@/infrastructure/appearance')>(),
  useAppearance: () => ({
    appearances: appearanceStateMock.appearances,
    selectedAppearanceId: appearanceStateMock.selectedAppearanceId,
    resolvedAppearanceId: appearanceStateMock.resolvedAppearanceId,
    initialized: true,
    status: 'ready',
    select: selectMock,
  }),
  usePrismPreferences: () => ({
    ambientAura: prismPrefsMock.ambientAura,
    accentTone: prismPrefsMock.accentTone,
    preferredTemperature: prismPrefsMock.preferredTemperature,
    setAmbientAura: setAmbientAuraMock,
    setAccentTone: setAccentToneMock,
    setPreferredTemperature: setPreferredTemperatureMock,
  }),
}));

vi.mock('@/app/global-search/productActionActivator', () => ({
  activateProductAction: activateProductActionMock,
}));

vi.mock('@/shared/utils/useAnchoredPopoverPosition', () => ({
  useAnchoredPopoverPosition: () => ({ top: 120, left: 16 }),
}));

describe('ThemeQuickSwitcher', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    appearanceStateMock.selectedAppearanceId = 'flint-prism-obsidian';
    appearanceStateMock.resolvedAppearanceId = 'flint-prism-obsidian';
    prismPrefsMock.ambientAura = true;
    prismPrefsMock.accentTone = 'follow';
    prismPrefsMock.preferredTemperature = 'warm';
    selectMock.mockReset();
    setAmbientAuraMock.mockReset();
    setAccentToneMock.mockReset();
    setPreferredTemperatureMock.mockReset();
    activateProductActionMock.mockReset();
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

  it('shows the four Prism themes with system toggle, optics tray, and settings entry', async () => {
    await act(async () => {
      root.render(<ThemeQuickSwitcher />);
    });

    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="nav-footer-theme-switcher"]');
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger!.click();
    });

    const popover = document.querySelector('[data-testid="nav-theme-quick-switcher-popover"]');
    expect(popover).not.toBeNull();

    const items = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="quick-switch-theme-item"]'));
    expect(items.map(item => item.dataset.appearanceId)).toEqual([
      'flint-prism-obsidian',
      'flint-prism-warm',
      'flint-prism-crystal',
      'flint-prism-alabaster',
    ]);

    const activePill = document.querySelector('[data-testid="quick-switch-active-theme-pill"]');
    expect(activePill?.textContent).toBe('Prism Obsidian');

    const optics = document.querySelector('[data-testid="quick-switch-prism-optics"]');
    expect(optics?.getAttribute('data-prism-active')).toBe('true');

    await act(async () => {
      items[2].click();
    });
    expect(selectMock).toHaveBeenCalledWith('flint-prism-crystal');

    const systemToggle = document.querySelector<HTMLButtonElement>('[data-testid="quick-switch-system-toggle"]');
    await act(async () => {
      systemToggle!.click();
    });
    expect(selectMock).toHaveBeenCalledWith('system');

    const auraToggle = document.querySelector<HTMLButtonElement>('[data-testid="quick-switch-prism-aura-toggle"]');
    await act(async () => {
      auraToggle!.click();
    });
    expect(setAmbientAuraMock).toHaveBeenCalledWith(false);

    const irisBtn = document.querySelector<HTMLButtonElement>('[data-accent-tone="iris"]');
    await act(async () => {
      irisBtn!.click();
    });
    expect(setAccentToneMock).toHaveBeenCalledWith('iris');

    const settingsBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-switch-open-settings"]');
    await act(async () => {
      settingsBtn!.click();
    });
    expect(activateProductActionMock).toHaveBeenCalledWith('settings.open');
  });

  it('shows temperature pair controls and resolved active pill when following system', async () => {
    appearanceStateMock.selectedAppearanceId = 'system';
    appearanceStateMock.resolvedAppearanceId = 'flint-prism-alabaster';

    await act(async () => {
      root.render(<ThemeQuickSwitcher />);
    });

    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="nav-footer-theme-switcher"]');
    await act(async () => {
      trigger!.click();
    });

    const activePill = document.querySelector('[data-testid="quick-switch-active-theme-pill"]');
    expect(activePill?.textContent).toBe('Prism Alabaster');

    const coolBtn = document.querySelector<HTMLButtonElement>('[data-testid="quick-switch-temperature-option"][data-temperature="cool"]');
    expect(coolBtn).not.toBeNull();
    await act(async () => {
      coolBtn!.click();
    });
    expect(setPreferredTemperatureMock).toHaveBeenCalledWith('cool');
  });
});
