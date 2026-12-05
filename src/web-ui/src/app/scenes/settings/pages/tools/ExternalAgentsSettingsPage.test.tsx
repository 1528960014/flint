// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const acpApiMock = vi.hoisted(() => ({
  loadJsonConfig: vi.fn(),
  saveJsonConfig: vi.fn(),
}));

const setActiveViewMock = vi.hoisted(() => vi.fn());
const notifySuccessMock = vi.hoisted(() => vi.fn());

vi.mock('@/app/scenes/settings/settingsStore', () => ({
  useSettingsStore: (selector: (state: { setActiveView: typeof setActiveViewMock }) => unknown) =>
    selector({ setActiveView: setActiveViewMock }),
}));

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
}));

vi.mock('@/features/antigravity', () => ({
  AntigravityAccountsSection: () => <div data-testid="antigravity-section" />,
}));

vi.mock('@/infrastructure/config/components/AcpAgentsConfig', () => ({
  default: ({
    viewId,
    onViewChange,
  }: {
    viewId: string;
    onViewChange?: (view: 'local' | 'ssh' | 'json') => void;
  }) => (
    <div data-testid="acp-agents-stub" data-view={viewId}>
      <button
        type="button"
        data-testid="open-acp-json"
        onClick={() => onViewChange?.('json')}
      >
        JSON
      </button>
    </div>
  ),
}));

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

    acpApiMock.loadJsonConfig.mockResolvedValue(
      JSON.stringify({ acpClients: { omp: { command: 'omp', args: ['acp'] } } }, null, 2),
    );
    acpApiMock.saveJsonConfig.mockResolvedValue(undefined);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('opens SharedJsonConfigModal, preserves invalid drafts, and refreshes list when deleting the last ACP entry', async () => {
    const changedListener = vi.fn();
    window.addEventListener('openbitfun:acp-clients-changed', changedListener);

    act(() => {
      root.render(<ExternalAgentsSettingsPage viewId="local" navigationRequestId={1} />);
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
    expect(setActiveViewMock).toHaveBeenLastCalledWith('local');

    window.removeEventListener('openbitfun:acp-clients-changed', changedListener);
  });
});
