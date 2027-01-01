// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const acpApiMock = vi.hoisted(() => ({
  loadJsonConfig: vi.fn(),
  saveJsonConfig: vi.fn(),
}));

const notifySuccessMock = vi.hoisted(() => vi.fn());

// Exercise the real guarded store and the scene's single nested ConfirmDialog.
vi.mock('@/app/scenes/settings/settingsRegistry', () => ({
  DEFAULT_SETTINGS_PAGE_ID: 'tools.external-agents',
  SETTINGS_PAGE_MANIFESTS: [],
  getSettingsPageManifest: () => ({ component: ExternalAgentsSettingsPage }),
  isSettingsPageId: (id: string) => id === 'tools.external-agents',
  isSettingsPageReady: () => true,
  preloadSettingsPage: vi.fn(),
  preloadAllSettingsSearchNamespaces: vi.fn(async () => undefined),
}));
vi.mock('@/app/scenes/settings/pages/shared/SettingsPage', () => ({ SettingsPage: () => null }));
vi.mock('@/infrastructure/config/components/common', () => ({
  ConfigLoadingState: () => null,
  ConfigRetryState: () => null,
}));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }) };
});

vi.mock('@/infrastructure/api/service-api/ACPClientAPI', () => ({
  ACPClientAPI: acpApiMock,
}));

vi.mock('@/shared/notification-system', () => ({
  useNotification: () => ({
    success: notifySuccessMock,
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  }),
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
  i18nService: { t: (key: string) => key, formatNumber: String },
}));

vi.mock('@/features/antigravity', () => ({
  AntigravityAccountsSection: () => <div data-testid="antigravity-section" />,
  AntigravityInlineAccountPill: ({ onOpenPool }: { onOpenPool: () => void }) => (
    <button type="button" data-testid="antigravity-inline-pool-pill" onClick={onOpenPool}>
      Pool
    </button>
  ),
}));

vi.mock('@/infrastructure/config/components/AcpAgentsConfig', () => ({
  default: ({
    viewId,
    onViewChange,
    accountsTab,
    renderLocalPresetMeta,
  }: {
    viewId: string;
    onViewChange?: (view: 'local' | 'accounts' | 'ssh' | 'json') => void;
    accountsTab?: { label: React.ReactNode; content: React.ReactNode };
    renderLocalPresetMeta?: (presetId: string) => React.ReactNode;
  }) => (
    <div data-testid="acp-agents-stub" data-view={viewId}>
      <button
        type="button"
        data-testid="open-acp-json"
        onClick={() => onViewChange?.('json')}
      >
        JSON
      </button>
      {accountsTab && (
        <button
          type="button"
          data-testid="open-acp-accounts"
          onClick={() => onViewChange?.('accounts')}
        >
          {accountsTab.label}
        </button>
      )}
      {viewId === 'local' && renderLocalPresetMeta?.('antigravity')}
      {viewId === 'accounts' && accountsTab?.content}
    </div>
  ),
}));

import SettingsScene from '../../SettingsScene';
import { useSettingsStore } from '../../settingsStore';
import {
  abandonSettingsDraftsForContextSwitch,
  getSettingsDraftSnapshot,
  resetSettingsDraftRegistryForTests,
} from '@/infrastructure/config/settingsDraftRegistry';
import { activateSurface } from '@/infrastructure/peer-device/deviceSurface';
import ExternalAgentsSettingsPage from './ExternalAgentsSettingsPage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  nativeSetter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function guardAction(action: 'keepEditing' | 'discardAndLeave' | 'saveAndLeave') {
  const dialog = document.querySelector('[data-testid="settings-unsaved-navigation-dialog"]');
  const button = Array.from(dialog!.querySelectorAll('button')).find((candidate) =>
    candidate.textContent?.includes(`changeGuard.${action}`),
  );
  button!.click();
}

describe('ExternalAgentsSettingsPage shared JSON modal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    root = createRoot(container);
    resetSettingsDraftRegistryForTests();
    useSettingsStore.setState({ activeViewId: 'local', navigationRequestId: 1 });

    acpApiMock.loadJsonConfig.mockResolvedValue(
      JSON.stringify({ acpClients: { omp: { command: 'omp', args: ['acp'] } } }, null, 2),
    );
    acpApiMock.saveJsonConfig.mockResolvedValue(undefined);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    resetSettingsDraftRegistryForTests();
    activateSurface('local');
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('opens SharedJsonConfigModal, preserves invalid drafts, and refreshes list when deleting the last ACP entry', async () => {
    const changedListener = vi.fn();
    window.addEventListener('openbitfun:acp-clients-changed', changedListener);

    act(() => {
      root.render(<SettingsScene />);
    });

    const openBtn = document.querySelector<HTMLButtonElement>('[data-testid="open-acp-json"]')!;
    await act(async () => {
      openBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="acp-json-input"]')!;
    const saveBtn = document.querySelector<HTMLButtonElement>('[data-testid="acp-json-save"]')!;

    // Invalid schema (missing command) must preserve user draft and not save.
    const invalidDraft = '{"acpClients":{"omp":{"args":["acp"]}}}';
    act(() => setTextareaValue(input, invalidDraft));
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });

    expect(acpApiMock.saveJsonConfig).not.toHaveBeenCalled();
    expect(input.value).toBe(invalidDraft);
    expect(document.querySelector('[data-testid="acp-json-error"]')?.textContent).toContain(
      'json.commandRequired',
    );

    // Valid empty acpClients (deleting last entry) must save and dispatch refresh event.
    const emptyDraft = '{\n  "acpClients": {}\n}';
    act(() => setTextareaValue(input, emptyDraft));
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(acpApiMock.saveJsonConfig).toHaveBeenCalledWith(emptyDraft);
    expect(changedListener).toHaveBeenCalledOnce();
    expect(notifySuccessMock).toHaveBeenCalledWith('notifications.saveSuccess');
    expect(useSettingsStore.getState().activeViewId).toBe('local');
    expect(getSettingsDraftSnapshot().pendingNavigation).toBeNull();

    window.removeEventListener('openbitfun:acp-clients-changed', changedListener);
  });

  it.each(['discardAndLeave', 'saveAndLeave'] as const)(
    'guards Escape, header close and Cancel; %s returns to SSH without a second prompt',
    async (action) => {
      useSettingsStore.setState({ activeViewId: 'ssh' });
      act(() => root.render(<SettingsScene />));
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="open-acp-json"]')!.click());
      const input = document.querySelector<HTMLTextAreaElement>('[data-testid="acp-json-input"]')!;
      const draft = '{"acpClients":{}}';
      act(() => setTextareaValue(input, draft));
      act(() => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(getSettingsDraftSnapshot().pendingNavigation?.resourceLabels).toEqual(['json.title']);
      expect(document.querySelectorAll('[role="alertdialog"][data-state="open"]')).toHaveLength(1);
      // Even a synthetic click through the confirmation cannot save the underlying editor.
      act(() => document.querySelector<HTMLButtonElement>('[data-testid="acp-json-save"]')!.click());
      expect(acpApiMock.saveJsonConfig).not.toHaveBeenCalled();
      act(() => guardAction('keepEditing'));
      expect(input.value).toBe(draft);
      expect(useSettingsStore.getState().activeViewId).toBe('json');

      act(() => document.querySelector<HTMLButtonElement>('[role="dialog"] [data-openbitfun-part="close"]')!.click());
      expect(getSettingsDraftSnapshot().pendingNavigation).not.toBeNull();
      act(() => guardAction('keepEditing'));
      act(() => document.querySelector<HTMLButtonElement>('[data-testid="acp-json-cancel"]')!.click());
      expect(useSettingsStore.getState().activeViewId).toBe('json');
      await act(async () => guardAction(action));
      expect(acpApiMock.saveJsonConfig).toHaveBeenCalledTimes(action === 'saveAndLeave' ? 1 : 0);
      expect(useSettingsStore.getState().activeViewId).toBe('ssh');
      expect(getSettingsDraftSnapshot()).toMatchObject({ pendingNavigation: null, resources: [] });
    },
  );

  it('keeps the JSON view on failure and commits only the requested outer view after retry', async () => {
    useSettingsStore.setState({ activeViewId: 'json' });
    await act(async () => root.render(<SettingsScene />));
    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="acp-json-input"]')!;
    const draft = '{"acpClients":{}}';
    act(() => setTextareaValue(input, draft));
    act(() => useSettingsStore.getState().setActiveView('json'));
    expect(acpApiMock.loadJsonConfig).toHaveBeenCalledOnce();
    expect(getSettingsDraftSnapshot().pendingNavigation).toBeNull();
    acpApiMock.saveJsonConfig.mockRejectedValueOnce(new Error('write refused'));
    act(() => useSettingsStore.getState().setActiveView('accounts'));
    await act(async () => guardAction('saveAndLeave'));
    expect(getSettingsDraftSnapshot().pendingNavigation?.failed).toBe(true);
    expect(useSettingsStore.getState().activeViewId).toBe('json');
    expect(input.value).toBe(draft);
    expect(document.querySelector('[data-testid="acp-json-error"]')?.textContent).toContain('write refused');
    expect(notifySuccessMock).not.toHaveBeenCalled();
    await act(async () => guardAction('saveAndLeave'));
    expect(useSettingsStore.getState()).toMatchObject({ activeViewId: 'accounts', navigationRequestId: 3 });
    expect(getSettingsDraftSnapshot().pendingNavigation).toBeNull();
    expect(notifySuccessMock).toHaveBeenCalledOnce();
  });

  it('ignores a pending save from a previous simulated activation', async () => {
    let finish!: () => void;
    acpApiMock.saveJsonConfig.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    useSettingsStore.setState({ activeViewId: 'json' });
    await act(async () => root.render(<SettingsScene />));
    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="acp-json-input"]')!;
    act(() => setTextareaValue(input, '{"acpClients":{}}'));
    act(() => document.querySelector<HTMLButtonElement>('[data-testid="acp-json-save"]')!.click());
    expect(acpApiMock.saveJsonConfig).toHaveBeenCalledOnce();
    acpApiMock.loadJsonConfig.mockResolvedValueOnce('{"acpClients":{"next":{"command":"demo"}}}');
    await act(async () => {
      abandonSettingsDraftsForContextSwitch();
      activateSurface('simulated-peer');
    });
    await act(async () => finish());
    expect(notifySuccessMock).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().activeViewId).toBe('json');
    expect(document.querySelector<HTMLTextAreaElement>('[data-testid="acp-json-input"]')!.value).toContain('next');
  });

  it('promotes Antigravity accounts to a dedicated tab and opens it from the inline preset pill', async () => {
    act(() => {
      root.render(<SettingsScene />);
    });

    const stub = document.querySelector('[data-testid="acp-agents-stub"]')!;
    expect(stub.getAttribute('data-view')).toBe('local');
    expect(document.querySelector('[data-testid="open-acp-accounts"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="antigravity-section"]')).toBeNull();

    const inlinePill = document.querySelector<HTMLButtonElement>('[data-testid="antigravity-inline-pool-pill"]')!;
    await act(async () => inlinePill.click());

    expect(useSettingsStore.getState().activeViewId).toBe('accounts');
    expect(document.querySelector('[data-testid="antigravity-section"]')).not.toBeNull();
  });
});
