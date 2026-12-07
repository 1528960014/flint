// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/infrastructure/i18n/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('./settingsRegistry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./settingsRegistry')>();
  return {
    ...actual,
    preloadSettingsShell: vi.fn(async () => undefined),
  };
});

vi.mock('./SettingsNav', () => ({
  default: () => (
    <nav data-testid="settings-nav">
      <div data-openbitfun-component="search-field">
        <input data-testid="settings-search-input" type="search" />
      </div>
    </nav>
  ),
}));

vi.mock('./SettingsScene', () => ({
  default: ({ isActive }: { isActive?: boolean }) => (
    <div
      data-testid="settings-scene"
      data-settings-active={isActive ? 'true' : 'false'}
    >
      <div data-testid="settings-scene-content" />
    </div>
  ),
}));

import SettingsModalOverlay from './SettingsModalOverlay';
import {
  discardAndContinueSettingsNavigation,
  getSettingsDraftSnapshot,
  registerSettingsDraft,
  resetSettingsDraftRegistryForTests,
} from '@/infrastructure/config/settingsDraftRegistry';
import {
  dismissSettingsModal,
  resetSceneStoreForTest,
  resolveSettingsModalBackdropTabId,
  useSceneStore,
} from '@/app/stores/sceneStore';
import { useNavSceneStore } from '@/app/stores/navSceneStore';

describe('SettingsModalOverlay Kettu floating modal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetSettingsDraftRegistryForTests();
    resetSceneStoreForTest();
    useNavSceneStore.getState().closeNavScene();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.querySelectorAll('[data-test-nested-overlay="true"]').forEach(el => el.remove());
    resetSettingsDraftRegistryForTests();
    resetSceneStoreForTest();
  });

  it('renders nothing when closed and renders modal card with nav, content, and close button when open', async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<SettingsModalOverlay isOpen={false} onClose={onClose} />));
    expect(container.querySelector('[data-testid="settings-modal-overlay"]')).toBeNull();

    await act(async () => root.render(<SettingsModalOverlay isOpen onClose={onClose} />));
    const overlay = container.querySelector('[data-testid="settings-modal-overlay"]');
    const dialog = container.querySelector('[data-testid="settings-modal-dialog"]');
    const closeBtn = container.querySelector<HTMLButtonElement>('[data-testid="settings-modal-close"]');

    expect(overlay).not.toBeNull();
    expect(dialog?.getAttribute('role')).toBe('dialog');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(container.querySelector('[data-testid="settings-modal-sidebar"] [data-testid="settings-nav"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="settings-modal-body"] [data-testid="settings-scene"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="settings-scene-content"]')).not.toBeNull();
    expect(closeBtn?.textContent).toContain('Esc');

    await act(async () => closeBtn?.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on backdrop scrim click but ignores clicks inside the floating modal card', async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<SettingsModalOverlay isOpen onClose={onClose} />));

    const overlay = container.querySelector<HTMLDivElement>('[data-testid="settings-modal-overlay"]')!;
    const dialog = container.querySelector<HTMLDivElement>('[data-testid="settings-modal-dialog"]')!;

    await act(async () => {
      dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      overlay.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape when unconsumed, and respects search input, IME, and inner overlays', async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<SettingsModalOverlay isOpen onClose={onClose} />));

    // 1. Search field Escape does not dismiss the modal.
    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="settings-search-input"]')!;
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    // 2. IME composing Escape does not dismiss the modal.
    const composingEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    Object.defineProperty(composingEvent, 'isComposing', { value: true });
    await act(async () => {
      window.dispatchEvent(composingEvent);
    });
    expect(onClose).not.toHaveBeenCalled();

    // 3. Inner dialog / select popover blocks modal Escape dismissal.
    const innerPopover = document.createElement('div');
    innerPopover.setAttribute('data-openbitfun-component', 'select-popup');
    innerPopover.setAttribute('data-test-nested-overlay', 'true');
    document.body.appendChild(innerPopover);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    innerPopover.remove();

    // 4. Unconsumed Escape cleanly closes Settings.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('preserves underlying workspace scene and sidebar nav when Settings opens, and guards unsaved drafts on dismiss', async () => {
    const scenes = useSceneStore.getState();
    scenes.openScene('git');
    scenes.openScene('settings');

    const state = useSceneStore.getState();
    expect(state.activeTabId).toBe('settings');
    expect(resolveSettingsModalBackdropTabId(state)).toBe('git');
    expect(useNavSceneStore.getState().showSceneNav).toBe(false);

    registerSettingsDraft({
      id: 'modal-draft',
      pageId: 'application.general',
      label: 'General draft',
      dirty: true,
      save: vi.fn(async () => true),
      discard: vi.fn(),
    });

    await act(async () => root.render(<SettingsModalOverlay isOpen onClose={dismissSettingsModal} />));

    // Dismiss with dirty draft triggers guard dialog instead of dropping Settings immediately.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useSceneStore.getState().activeTabId).toBe('settings');
    expect(getSettingsDraftSnapshot().pendingNavigation).not.toBeNull();

    // While draft guard is pending, Escape and backdrop clicks do not re-trigger close.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useSceneStore.getState().activeTabId).toBe('settings');

    // Discarding completes dismissal back to the previous scene.
    await act(async () => {
      await discardAndContinueSettingsNavigation();
    });
    expect(useSceneStore.getState().activeTabId).toBe('git');
  });
});
