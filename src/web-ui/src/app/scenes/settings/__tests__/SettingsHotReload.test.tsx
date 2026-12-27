// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activateSurface, LOCAL_SURFACE_ID } from '@/infrastructure/peer-device/deviceSurface';
import {
  getSettingsDraftSnapshot,
  registerSettingsDraft,
  resetSettingsDraftRegistryForTests,
  updateSettingsDraft,
} from '@/infrastructure/config/settingsDraftRegistry';
import {
  dismissSettingsModal,
  resetSceneStoreForTest,
  useSceneStore,
} from '@/app/stores/sceneStore';
import { useNavSceneStore } from '@/app/stores/navSceneStore';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Mock ONLY the low-level transport boundary (`configAPI`) so the real `configManager`
// cache, mutation queue, watcher fan-out, and `applyExternalReload()` run unmocked.
const configApiMocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  getConfigs: vi.fn(),
  setConfig: vi.fn(),
  resetConfig: vi.fn(),
  validateConfig: vi.fn(),
  exportConfig: vi.fn(),
  importConfig: vi.fn(),
  errorToast: vi.fn(),
}));

vi.mock('@/infrastructure/api/service-api/ConfigAPI', () => ({
  configAPI: {
    getConfig: configApiMocks.getConfig,
    getConfigs: configApiMocks.getConfigs,
    setConfig: configApiMocks.setConfig,
    resetConfig: configApiMocks.resetConfig,
    validateConfig: configApiMocks.validateConfig,
    exportConfig: configApiMocks.exportConfig,
    importConfig: configApiMocks.importConfig,
  },
}));

// Lightweight Select shim because Radix/Popover portals rely on layout geometry unavailable in jsdom;
// all other `@openbitfun/ui` primitives (including `OverlayLayer` and `ConfirmDialog`) run real.
vi.mock('@openbitfun/ui', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    Select: ({
      value,
      disabled,
      options,
      onValueChange,
    }: {
      value: string;
      disabled?: boolean;
      options: Array<{ value: string; label: string }>;
      onValueChange: (value: string) => void;
    }) => (
      <select
        data-testid="mock-settings-select"
        value={value}
        disabled={disabled}
        onChange={event => onValueChange(event.target.value)}
      >
        {options.map(option => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    ),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: vi.fn() },
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
  i18nService: { t: (key: string) => key },
}));

vi.mock('@/infrastructure/i18n/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('@/shared/notification-system', () => ({
  notificationService: { error: configApiMocks.errorToast },
}));

// Keep `SettingsScene` real (including its unsaved-draft `ConfirmDialog` state machine);
// only stub `settingsRegistry` page manifest resolution so lazy-loaded unrelated pages
// (e.g. full AI model catalog) do not pull heavy external dependencies into jsdom.
// Components are created via `vi.hoisted` so the hoisted `vi.mock('../settingsRegistry')` factory
// never hits a temporal dead zone when `settingsStore` imports `settingsRegistry` before top-level code runs.
const testPages = vi.hoisted(() => ({
  general: null as React.ComponentType | null,
  models: null as React.ComponentType | null,
}));

vi.mock('../settingsRegistry', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  const getRealManifest = actual.getSettingsPageManifest as (pageId: string) => Record<string, unknown>;
  return {
    ...actual,
    preloadSettingsShell: vi.fn(async () => undefined),
    preloadSettingsPage: vi.fn(async () => undefined),
    isSettingsPageReady: () => true,
    getSettingsPageManifest: (pageId: string) => {
      const manifest = getRealManifest(pageId);
      if (pageId === 'application.general' && testPages.general) {
        return {
          ...manifest,
          resolvedComponent: testPages.general,
        };
      }
      if (pageId === 'ai.models' && testPages.models) {
        return {
          ...manifest,
          resolvedComponent: testPages.models,
        };
      }
      return manifest;
    },
  };
});

// Mock `SettingsNav` solely to avoid i18next search-index bootstrapping;
// clicks route directly through the real `useSettingsStore().openPage(...)` state machine.
vi.mock('../SettingsNav', () => ({
  default: () => {
    const { activePageId, openPage } = useSettingsStore();
    return (
      <nav data-testid="settings-nav" data-active-page={activePageId}>
        <div data-openbitfun-component="search-field">
          <input data-testid="settings-search-input" type="search" />
        </div>
        <button
          type="button"
          data-testid="nav-btn-general"
          onClick={() => openPage('application.general')}
        >
          General
        </button>
        <button
          type="button"
          data-testid="nav-btn-ai"
          onClick={() => openPage('ai.models')}
        >
          Models
        </button>
      </nav>
    );
  },
}));

import { configManager } from '@/infrastructure/config/services/ConfigManager';
import SettingsModalOverlay from '../SettingsModalOverlay';
import MessageSendingSettingsSection from '../pages/application/MessageSendingSettingsSection';
import { useSettingsStore } from '../settingsStore';

testPages.general = MessageSendingSettingsSection;
testPages.models = () => <div data-testid="settings-page-models">Models Page</div>;

describe('SettingsHotReload: real ConfigManager hot-reload, write-failure rollback, real SettingsScene draft ConfirmDialog & Esc focus restoration', () => {
  let container: HTMLDivElement;
  let root: Root;
  let hostSendMode: string;

  beforeEach(() => {
    activateSurface(LOCAL_SURFACE_ID);
    configManager.clearCache();
    resetSettingsDraftRegistryForTests();
    resetSceneStoreForTest();
    useNavSceneStore.getState().closeNavScene();
    useSettingsStore.setState({
      activePageId: 'application.general',
      activeViewId: null,
      activeSectionId: null,
      navigationRequestId: 0,
      pageTransitionTarget: null,
      pageTransitionMotion: 'instant',
      pageTransitionSequence: 0,
      searchQuery: '',
    });

    hostSendMode = 'immediate';
    configApiMocks.getConfig.mockReset().mockImplementation(async (path?: string) => {
      if (path === 'app.flow_chat.send_during_turn') {
        return hostSendMode;
      }
      return undefined;
    });
    configApiMocks.getConfigs.mockReset().mockImplementation(async (paths: string[]) => {
      const out: Record<string, unknown> = {};
      for (const path of paths) {
        out[path] = path === 'app.flow_chat.send_during_turn' ? hostSendMode : undefined;
      }
      return out;
    });
    configApiMocks.setConfig.mockReset().mockImplementation(async (path: string, value: string) => {
      if (path === 'app.flow_chat.send_during_turn') {
        hostSendMode = value;
      }
    });
    configApiMocks.errorToast.mockReset();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    configManager.clearCache();
    resetSettingsDraftRegistryForTests();
    resetSceneStoreForTest();
    activateSurface(LOCAL_SURFACE_ID);
    vi.clearAllMocks();
  });
  it('hot-reloads through real ConfigManager.applyExternalReload() and rolls back UI + cache on configAPI write failure', async () => {
    await act(async () => {
      root.render(<SettingsModalOverlay isOpen onClose={vi.fn()} />);
    });

    const select = () => container.querySelector<HTMLSelectElement>('[data-testid="mock-settings-select"]')!;
    expect(select().value).toBe('immediate');
    expect(configManager.getCachedConfig('app.flow_chat.send_during_turn')).toBe('immediate');

    // External hot-reload: host config mutates out-of-band -> real `configManager.applyExternalReload()`
    // invalidates cache, batch-reloads tracked paths via `configAPI.getConfigs`, and notifies watchers -> UI updates to 'queue'.
    hostSendMode = 'queue';
    await act(async () => {
      await configManager.applyExternalReload();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(configApiMocks.getConfigs).toHaveBeenCalledWith(['app.flow_chat.send_during_turn']);
    expect(configManager.getCachedConfig('app.flow_chat.send_during_turn')).toBe('queue');
    expect(select().value).toBe('queue');

    // Persistence failure: user attempts switch back to 'immediate'; `configAPI.setConfig` rejects ->
    // real `configManager.setConfig` invalidates overlapping cache without committing the failed value,
    // UI stays on 'queue', emits error toast, and re-enables the control.
    const writeFailure = Promise.withResolvers<void>();
    configApiMocks.setConfig.mockReturnValueOnce(writeFailure.promise);

    await act(async () => {
      select().value = 'immediate';
      select().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(select().disabled).toBe(true);

    await act(async () => {
      writeFailure.reject(new Error('Disk full'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(select().value).toBe('queue');
    expect(select().disabled).toBe(false);
    expect(configApiMocks.errorToast).toHaveBeenCalledWith('messageSending.saveFailed');
    expect(configManager.getCachedConfig('app.flow_chat.send_during_turn')).toBeUndefined();

    // Subsequent valid write succeeds through real `configManager.setConfig`, updates cache & host, and hot-reloads UI to 'immediate'.
    await act(async () => {
      select().value = 'immediate';
      select().dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(configApiMocks.setConfig).toHaveBeenLastCalledWith('app.flow_chat.send_during_turn', 'immediate');
    expect(hostSendMode).toBe('immediate');
    expect(configManager.getCachedConfig('app.flow_chat.send_during_turn')).toBe('immediate');
    expect(select().value).toBe('immediate');
    expect(select().disabled).toBe(false);
  });

  it('blocks navigation via real SettingsScene ConfirmDialog when dirty draft save fails, supports cancel/discard, and restores opener focus on Esc', async () => {
    const opener = document.createElement('button');
    opener.textContent = 'Settings trigger';
    document.body.appendChild(opener);
    opener.focus();
    expect(document.activeElement).toBe(opener);

    useSceneStore.getState().openScene('git');
    useSceneStore.getState().openScene('settings');

    const saveDraft = vi.fn(async () => false);
    const discardDraft = vi.fn();
    const unregister = registerSettingsDraft({
      id: 'hot-reload-draft',
      pageId: 'application.general',
      label: 'General Draft',
      dirty: true,
      save: saveDraft,
      discard: discardDraft,
    });

    await act(async () => {
      root.render(<SettingsModalOverlay isOpen onClose={dismissSettingsModal} />);
    });

    const modalDialog = container.querySelector<HTMLDivElement>('[data-testid="settings-modal-dialog"]')!;
    expect(modalDialog.contains(document.activeElement)).toBe(true);

    const getGuardDialog = () =>
      document.querySelector<HTMLElement>('[data-testid="settings-unsaved-navigation-dialog"]');
    const waitForGuardDialogUnmount = async () => {
      await vi.waitFor(() => {
        expect(getGuardDialog()).toBeNull();
      });
    };
    const clickGuardDialogButton = async (label: string) => {
      const btn = Array.from(getGuardDialog()?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
        button => button.textContent?.trim() === label,
      );
      expect(btn).toBeDefined();
      await act(async () => {
        btn?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    // Clicking another nav page while draft is dirty parks pendingNavigation and opens real SettingsScene ConfirmDialog.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="nav-btn-ai"]')?.click();
    });
    expect(useSettingsStore.getState().activePageId).toBe('application.general');
    expect(getSettingsDraftSnapshot().pendingNavigation?.resourceIds).toEqual(['hot-reload-draft']);
    expect(getGuardDialog()).not.toBeNull();
    expect(getGuardDialog()?.textContent).toContain('General Draft');

    // Clicking "Save and leave" when save returns false keeps user on source page, marks failed=true, and switches dialog copy to error.
    await clickGuardDialogButton('changeGuard.saveAndLeave');
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().activePageId).toBe('application.general');
    expect(getSettingsDraftSnapshot().pendingNavigation?.failed).toBe(true);
    expect(getGuardDialog()?.textContent).toContain('changeGuard.saveFailed');

    // While pendingNavigation is active, Escape must NOT close the Settings modal.
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useSceneStore.getState().activeTabId).toBe('settings');

    // Clicking "Keep editing" cancels pendingNavigation and closes the ConfirmDialog without switching pages.
    await clickGuardDialogButton('changeGuard.keepEditing');
    expect(getSettingsDraftSnapshot().pendingNavigation).toBeNull();
    await waitForGuardDialogUnmount();

    // Re-triggering navigation and clicking "Discard and leave" runs discard() and navigates to ai.models.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="nav-btn-ai"]')?.click();
    });
    expect(getGuardDialog()).not.toBeNull();
    await clickGuardDialogButton('changeGuard.discardAndLeave');
    await waitForGuardDialogUnmount();
    expect(discardDraft).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().activePageId).toBe('ai.models');
    expect(container.querySelector('[data-testid="settings-page-models"]')).not.toBeNull();

    // Mark draft clean, verify Escape inside a non-empty search input stays local, then empty search Escape dismisses modal and restores focus to opener.
    await act(async () => {
      updateSettingsDraft('hot-reload-draft', { dirty: false });
    });
    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="settings-search-input"]')!;
    searchInput.value = 'proxy';
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useSceneStore.getState().activeTabId).toBe('settings');

    searchInput.value = '';
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useSceneStore.getState().activeTabId).toBe('git');

    await act(async () => {
      root.render(<SettingsModalOverlay isOpen={false} onClose={dismissSettingsModal} />);
    });
    expect(document.activeElement).toBe(opener);

    unregister();
    opener.remove();
  });
});
