// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mcpApiMock = vi.hoisted(() => ({
  getCachedServers: vi.fn(() => undefined),
  getServers: vi.fn(),
  loadMCPJsonConfig: vi.fn(),
  saveMCPJsonConfig: vi.fn(),
  listResources: vi.fn(),
  listPrompts: vi.fn(),
  startServer: vi.fn(),
  stopServer: vi.fn(),
  restartServer: vi.fn(),
  deleteServer: vi.fn(),
  enableServer: vi.fn(),
  updateRemoteAuth: vi.fn(),
  startRemoteOAuth: vi.fn(),
  getRemoteOAuthSession: vi.fn(),
  cancelRemoteOAuth: vi.fn(),
}));

const notificationMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));

vi.mock('@/infrastructure/api/service-api/MCPAPI', () => ({
  MCPAPI: mcpApiMock,
}));

vi.mock('@/infrastructure/api/service-api/SystemAPI', () => ({
  systemAPI: { openExternal: vi.fn() },
}));

vi.mock('@/shared/notification-system', () => ({
  useNotification: () => notificationMock,
}));

vi.mock('@/infrastructure/runtime', () => ({
  isDesktopRuntime: () => true,
}));

vi.mock('@/infrastructure/peer-device/peerDeviceContextState', () => ({
  usePeerDeviceModeOptional: () => null,
}));

vi.mock('@/infrastructure/confirm-dialog', () => ({
  confirmDanger: vi.fn().mockResolvedValue(true),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && 'count' in options ? `${key}:${options.count}` : key,
  }),
}));

vi.mock('@/infrastructure/config/components/MCPServerConfigDialog', () => ({
  MCPServerConfigDialog: () => <div data-testid="visual-server-dialog" />,
}));

vi.mock('./WebSearchSettingsPage', () => ({
  WebSearchSettingsSection: () => null,
}));

vi.mock('./ModulesPanelsSettingsPage', () => ({
  ModulesPanelsSection: () => null,
}));

import {
  cancelPendingSettingsNavigation,
  getSettingsDraftSnapshot,
  requestSettingsNavigation,
  resetSettingsDraftRegistryForTests,
  saveAndContinueSettingsNavigation,
} from '@/infrastructure/config/settingsDraftRegistry';
import McpSettingsPage from './McpSettingsPage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  nativeSetter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('McpSettingsPage', () => {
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

    mcpApiMock.getServers.mockResolvedValue([
      {
        id: 'github-mcp',
        name: 'GitHub MCP',
        status: 'NeedsAuth',
        statusMessage:
          'Authorization failed: invalid or expired access token (invalid_token, HTTP 401). Re-authorize via OAuth or update the Bearer token.',
        serverType: 'remote',
        transport: 'streamable-http',
        enabled: true,
        autoStart: false,
        url: 'https://mcp.github.example/v1/streamable-http',
        authConfigured: false,
        oauthEnabled: true,
        startSupported: true,
      },
      {
        id: 'local-fs',
        name: 'Local Files',
        status: 'Healthy',
        serverType: 'local',
        transport: 'stdio',
        enabled: true,
        autoStart: true,
        command: 'npx',
        commandAvailable: true,
        commandSource: 'system',
        startSupported: true,
      },
    ]);
    mcpApiMock.loadMCPJsonConfig.mockResolvedValue({
      jsonConfig: JSON.stringify(
        {
          mcpServers: {
            'github-mcp': { url: 'https://mcp.github.example/v1/streamable-http' },
            'local-fs': { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] },
          },
        },
        null,
        2,
      ),
      fingerprint: 'fp-1',
    });
    mcpApiMock.listResources.mockResolvedValue([{ uri: 'file:///a', name: 'a' }]);
    mcpApiMock.listPrompts.mockResolvedValue([{ name: 'summarize' }]);
    mcpApiMock.getRemoteOAuthSession.mockResolvedValue(null);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    resetSettingsDraftRegistryForTests();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders compact collapsed rows and progressively discloses details and capabilities on expand', async () => {
    await act(async () => {
      root.render(<McpSettingsPage />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const rows = document.querySelectorAll('[data-testid="mcp-server-item"]');
    expect(rows).toHaveLength(2);

    // Details are hidden until expanded.
    expect(document.querySelector('[data-testid="mcp-server-details-github-mcp"]')).toBeNull();
    expect(document.querySelector('[data-testid="mcp-server-details-local-fs"]')).toBeNull();

    // Expand remote server with NeedsAuth status.
    const expandRemote = document.querySelector<HTMLButtonElement>(
      '[data-testid="mcp-server-expand-github-mcp"]',
    )!;
    await act(async () => {
      expandRemote.click();
      await Promise.resolve();
    });

    const notice = document.querySelector('[data-testid="mcp-server-notice-github-mcp"]');
    expect(notice?.textContent).toContain('invalid_token');

    // Expand healthy local server and verify resources/prompts load lazily.
    const expandLocal = document.querySelector<HTMLButtonElement>(
      '[data-testid="mcp-server-expand-local-fs"]',
    )!;
    await act(async () => {
      expandLocal.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const localDetails = document.querySelector('[data-testid="mcp-server-details-local-fs"]');
    expect(localDetails?.textContent).toContain('server.resourcesCount:1');
    expect(localDetails?.textContent).toContain('server.promptsCount:1');
  });

  it('uses SharedJsonConfigModal, preserves invalid drafts, and refreshes immediately when deleting the last server', async () => {
    mcpApiMock.saveMCPJsonConfig.mockResolvedValue({ runtimeApplied: true });

    await act(async () => {
      root.render(<McpSettingsPage />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const openJsonBtn = document.querySelector<HTMLButtonElement>('[data-testid="mcp-json-toggle"]')!;
    act(() => openJsonBtn.click());

    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="mcp-json-input"]')!;
    const saveBtn = document.querySelector<HTMLButtonElement>('[data-testid="mcp-json-save"]')!;

    // Invalid schema: draft must be preserved.
    const badDraft = '{"mcpServers":{"broken":{}}}';
    act(() => setTextareaValue(input, badDraft));
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });
    expect(mcpApiMock.saveMCPJsonConfig).not.toHaveBeenCalled();
    expect(input.value).toBe(badDraft);
    expect(document.querySelector('[data-testid="mcp-json-error"]')?.textContent).toContain(
      "must provide either 'command'",
    );

    // Delete all servers -> list must immediately refresh to empty.
    mcpApiMock.getServers.mockResolvedValue([]);
    mcpApiMock.loadMCPJsonConfig.mockResolvedValue({
      jsonConfig: '{\n  "mcpServers": {}\n}',
      fingerprint: 'fp-2',
    });

    const emptyDraft = '{\n  "mcpServers": {}\n}';
    act(() => setTextareaValue(input, emptyDraft));
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mcpApiMock.saveMCPJsonConfig).toHaveBeenCalledWith(emptyDraft, 'fp-1');
    expect(document.querySelectorAll('[data-testid="mcp-server-item"]')).toHaveLength(0);
    expect(document.querySelector('[data-testid="mcp-empty-state"]')).not.toBeNull();
  });

  it('closes cleanly without a prompt and blocks leaving MCP until validation and save succeed', async () => {
    await act(async () => root.render(<McpSettingsPage />));
    const open = document.querySelector<HTMLButtonElement>('[data-testid="mcp-json-toggle"]')!;
    act(() => open.click());
    act(() => document.querySelector<HTMLButtonElement>('[data-testid="mcp-json-cancel"]')!.click());
    expect(getSettingsDraftSnapshot()).toMatchObject({ resources: [], pendingNavigation: null });
    act(() => open.click());
    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="mcp-json-input"]')!;
    const commit = vi.fn();
    const leave = () => requestSettingsNavigation(
      { pageId: 'tools.mcp' }, { kind: 'settings', pageId: 'application.general' }, commit,
    );
    act(() => setTextareaValue(input, '{"mcpServers":{"broken":{}}}'));
    expect(leave()).toBe(false);
    await act(async () => { expect(await saveAndContinueSettingsNavigation()).toBe(false); });
    expect(mcpApiMock.saveMCPJsonConfig).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    act(() => cancelPendingSettingsNavigation());

    const draft = '{"mcpServers":{}}';
    act(() => setTextareaValue(input, draft));
    mcpApiMock.saveMCPJsonConfig.mockRejectedValueOnce(new Error('conflict'))
      .mockResolvedValueOnce({ runtimeApplied: true });
    expect(leave()).toBe(false);
    await act(async () => { expect(await saveAndContinueSettingsNavigation()).toBe(false); });
    expect(commit).not.toHaveBeenCalled();
    expect(input.value).toBe(draft);
    expect(getSettingsDraftSnapshot().pendingNavigation?.failed).toBe(true);
    expect(document.querySelector('[data-testid="mcp-json-error"]')?.textContent).toContain('conflict');
    await act(async () => { expect(await saveAndContinueSettingsNavigation()).toBe(true); });
    expect(mcpApiMock.saveMCPJsonConfig).toHaveBeenLastCalledWith(draft, 'fp-1');
    expect(commit).toHaveBeenCalledOnce();
    expect(getSettingsDraftSnapshot().pendingNavigation).toBeNull();
  });
});
