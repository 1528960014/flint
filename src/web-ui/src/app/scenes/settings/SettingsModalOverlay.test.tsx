// @vitest-environment jsdom

import React, { act, useEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDismissibleLayer } from '@openbitfun/ui';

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
import { useSettingsStore } from './settingsStore';

describe('SettingsModalOverlay Kettu floating modal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetSettingsDraftRegistryForTests();
    resetSceneStoreForTest();
    useSettingsStore.setState(useSettingsStore.getInitialState());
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
    useSettingsStore.setState(useSettingsStore.getInitialState());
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

  it('switches the narrow directory without unmounting detail and returns focus on Escape', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const onClose = vi.fn();
    try {
      await act(async () => root.render(<SettingsModalOverlay isOpen onClose={onClose} />));
      const toggle = container.querySelector<HTMLButtonElement>('[aria-controls="settings-modal-sidebar"]')!;
      const detail = container.querySelector('[data-testid="settings-scene-content"]');
      const search = container.querySelector<HTMLInputElement>('[data-testid="settings-search-input"]')!;
      await act(async () => toggle.click());
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(search);
      await act(async () => {
        search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('[data-testid="settings-scene-content"]')).toBe(detail);
      expect(document.activeElement).toBe(toggle);
      expect(onClose).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('closes on backdrop scrim pointer-down but ignores pointer-downs inside the floating modal card', async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<SettingsModalOverlay isOpen onClose={onClose} />));

    const overlay = container.querySelector<HTMLDivElement>('[data-testid="settings-modal-overlay"]')!;
    const dialog = container.querySelector<HTMLDivElement>('[data-testid="settings-modal-dialog"]')!;

    await act(async () => {
      dialog.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      overlay.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape when unconsumed, and respects search input, IME, and registered inner overlays', async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<SettingsModalOverlay isOpen onClose={onClose} />));

    // 1. Non-empty search field Escape does not dismiss the modal; empty search field lets Escape proceed.
    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="settings-search-input"]')!;
    searchInput.value = 'proxy';
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    searchInput.value = '';
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    onClose.mockClear();

    // 2. IME composing Escape does not dismiss the modal.
    const composingEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    Object.defineProperty(composingEvent, 'isComposing', { value: true });
    await act(async () => {
      window.dispatchEvent(composingEvent);
    });
    expect(onClose).not.toHaveBeenCalled();

    // 3. A nested overlay registered with the stack is the top dismissible and
    //    consumes Escape first; Settings stays open.
    const innerDismiss = vi.fn();
    function InnerOverlay(): React.ReactElement {
      const innerRef = useRef<HTMLDivElement>(null);
      useDismissibleLayer({ enabled: true, layerRef: innerRef, dismissOnEscape: true, onDismiss: innerDismiss });
      return <div ref={innerRef} data-test-nested-overlay="true" />;
    }
    const dialog = container.querySelector<HTMLDivElement>('[data-testid="settings-modal-dialog"]')!;
    const innerContainer = document.createElement('div');
    dialog.appendChild(innerContainer);
    const innerRoot = createRoot(innerContainer);
    await act(async () => innerRoot.render(<InnerOverlay />));
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(innerDismiss).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => innerRoot.unmount());
    innerContainer.remove();

    // 4. Unconsumed Escape cleanly closes Settings.
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('traps focus inside the modal while open and restores it on close', async () => {
    const onClose = vi.fn();
    const opener = document.createElement('button');
    opener.textContent = 'Open settings';
    document.body.appendChild(opener);
    opener.focus();

    await act(async () => root.render(<SettingsModalOverlay isOpen onClose={onClose} />));
    const dialog = container.querySelector<HTMLDivElement>('[data-testid="settings-modal-dialog"]')!;

    // autoFocus moved focus into the trap domain.
    expect(dialog.contains(document.activeElement)).toBe(true);

    // A stray focus outside the trap domain is redirected back inside.
    opener.focus();
    await act(async () => {
      opener.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(dialog.contains(document.activeElement)).toBe(true);

    await act(async () => root.render(<SettingsModalOverlay isOpen={false} onClose={onClose} />));
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
    opener.remove();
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
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useSceneStore.getState().activeTabId).toBe('settings');
    expect(getSettingsDraftSnapshot().pendingNavigation).not.toBeNull();

    // While draft guard is pending, Escape and backdrop clicks do not re-trigger close.
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useSceneStore.getState().activeTabId).toBe('settings');

    // Discarding completes dismissal back to the previous scene.
    await act(async () => {
      await discardAndContinueSettingsNavigation();
    });
    expect(useSceneStore.getState().activeTabId).toBe('git');
  });

  it('pops an active sub-page on Escape before closing the modal, respecting IME and inner overlays', async () => {
    const onClose = vi.fn();
    useSettingsStore.getState().openDestination({ pageId: 'application.remote' }, 'instant', { subPage: 'ssh', rowId: 'conn.ssh' });
    await act(async () => root.render(<SettingsModalOverlay isOpen onClose={onClose} />));

    // IME composing Escape must not pop the sub-page or close the modal.
    const composingEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    Object.defineProperty(composingEvent, 'isComposing', { value: true });
    await act(async () => { window.dispatchEvent(composingEvent); });
    expect(useSettingsStore.getState().location?.subPage).toBe('ssh');
    expect(onClose).not.toHaveBeenCalled();

    // Inner overlay consumes Escape first, leaving the sub-page intact.
    const innerDismiss = vi.fn();
    function InnerOverlay(): React.ReactElement {
      const innerRef = useRef<HTMLDivElement>(null);
      useDismissibleLayer({ enabled: true, layerRef: innerRef, dismissOnEscape: true, onDismiss: innerDismiss });
      return <div ref={innerRef} data-test-nested-overlay="true" />;
    }
    const dialog = container.querySelector<HTMLDivElement>('[data-testid="settings-modal-dialog"]')!;
    const innerContainer = document.createElement('div');
    dialog.appendChild(innerContainer);
    const innerRoot = createRoot(innerContainer);
    await act(async () => innerRoot.render(<InnerOverlay />));
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(innerDismiss).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().location?.subPage).toBe('ssh');
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => innerRoot.unmount());
    innerContainer.remove();

    // First unconsumed Escape pops back to connectivity overview and requests focus restore.
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().activePageId).toBe('application.network');
    expect(useSettingsStore.getState().location).toMatchObject({ restore: true, rowId: 'conn.ssh' });

    // Second Escape closes the modal.
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not preventDefault Escape for pendingNavigation confirm dialogs or expanded comboboxes', async () => {
    const scenes = useSceneStore.getState();
    scenes.openScene('git');
    scenes.openScene('settings');
    registerSettingsDraft({
      id: 'escape-draft',
      pageId: 'application.general',
      label: 'Draft',
      dirty: true,
      save: vi.fn(async () => true),
      discard: vi.fn(),
    });
    await act(async () => root.render(<SettingsModalOverlay isOpen onClose={dismissSettingsModal} />));

    // Trigger pendingNavigation.
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(getSettingsDraftSnapshot().pendingNavigation).not.toBeNull();

    // A nested combobox receives an un-prevented Escape event during capture/target phase.
    const combo = document.createElement('button');
    combo.setAttribute('role', 'combobox');
    combo.setAttribute('aria-expanded', 'true');
    let preventedAtTarget: boolean | null = null;
    combo.addEventListener('keydown', event => { preventedAtTarget = event.defaultPrevented; });
    container.querySelector('[data-testid="settings-modal-dialog"]')!.appendChild(combo);
    const comboEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => { combo.dispatchEvent(comboEscape); });
    expect(preventedAtTarget).toBe(false);
    combo.remove();

    const confirmDismiss = vi.fn();
    function ConfirmOverlay(): React.ReactElement {
      const ref = useRef<HTMLDivElement>(null);
      useDismissibleLayer({ enabled: true, layerRef: ref, dismissOnEscape: true, onDismiss: confirmDismiss });
      return <div ref={ref} role="alertdialog" data-test-nested-overlay="true" />;
    }
    const dialogHost = document.createElement('div');
    container.querySelector('[data-testid="settings-modal-dialog"]')!.appendChild(dialogHost);
    const dialogRoot = createRoot(dialogHost);
    await act(async () => dialogRoot.render(<ConfirmOverlay />));
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(confirmDismiss).toHaveBeenCalledTimes(1);
    expect(useSceneStore.getState().activeTabId).toBe('settings');
    await act(async () => dialogRoot.unmount());
    dialogHost.remove();
  });
});
