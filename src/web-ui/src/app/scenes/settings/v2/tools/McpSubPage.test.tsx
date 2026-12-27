// @vitest-environment jsdom
import React, { act, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettingsStore } from '../../settingsStore';
import McpSubPage from './McpSubPage';
import { ToolsHubPage } from './ToolsHubPage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  getServers: vi.fn(),
  enableServer: vi.fn(),
  disableServer: vi.fn(),
  stopServer: vi.fn(),
  loadMCPJsonConfig: vi.fn(),
  saveMCPJsonConfig: vi.fn(),
  listResources: vi.fn(),
  listPrompts: vi.fn(),
  notify: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/infrastructure/api/service-api/MCPAPI', () => ({
  MCPAPI: {
    getServers: mocks.getServers,
    enableServer: mocks.enableServer,
    disableServer: mocks.disableServer,
    stopServer: mocks.stopServer,
    startServer: vi.fn(),
    restartServer: vi.fn(),
    deleteServer: vi.fn(),
    startRemoteOAuth: vi.fn(),
    getRemoteOAuthSession: vi.fn(async () => null),
    cancelRemoteOAuth: vi.fn(),
    updateRemoteAuth: vi.fn(),
    clearRemoteAuth: vi.fn(),
    loadMCPJsonConfig: mocks.loadMCPJsonConfig,
    saveMCPJsonConfig: mocks.saveMCPJsonConfig,
    listResources: mocks.listResources,
    listPrompts: mocks.listPrompts,
  },
}));
vi.mock('@/infrastructure/config/components/MCPServerConfigDialog', () => ({
  MCPServerConfigDialog: () => <div data-testid="mcp-editor-dialog" />,
}));
vi.mock('../../pages/tools/SharedJsonConfigModal', () => ({
  SharedJsonConfigModal: ({ open }: { open: boolean }) => (open ? <div data-testid="mcp-json-modal" /> : null),
}));
vi.mock('../../pages/tools/McpSettingsPage', () => ({
  validateMcpJsonSchema: () => ({ valid: true }),
}));
vi.mock('@/infrastructure/confirm-dialog', () => ({ confirmDanger: vi.fn(async () => false) }));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => mocks.notify }));
vi.mock('@/infrastructure/runtime', () => ({ isDesktopRuntime: () => true }));
vi.mock('@/infrastructure/peer-device/deviceSurface', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/peer-device/deviceSurface')>();
  const scope = { epoch: 1, surfaceId: 'local', isCurrent: () => true, assertCurrent: () => undefined, key: (...p: string[]) => p.join(':') };
  return { ...actual, getActiveSurfaceScope: () => scope };
});
vi.mock('@/infrastructure/config/components/common', () => ({
  ConfigLoadingState: () => <div data-testid="loading" />,
  ConfigRetryState: ({ message, onRetry }: { message: string; onRetry: () => void }) => (
    <button type="button" data-testid="retry" onClick={onRetry}>{message}</button>
  ),
}));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en-US' } }) };
});
vi.mock('@openbitfun/ui', () => {
  const wrap = ({ children }: PropsWithChildren) => <>{children}</>;
  return {
    Button: ({ children, disabled, onClick }: React.ComponentProps<'button'>) => (
      <button type="button" disabled={disabled} onClick={onClick}>{children}</button>
    ),
    SearchField: ({ value, onValueChange, placeholder }: {
      value: string; onValueChange: (v: string) => void; placeholder?: string;
    }) => (
      <input type="search" value={value} placeholder={placeholder} onChange={e => onValueChange(e.target.value)} />
    ),
    StatusPill: ({ children }: PropsWithChildren) => <span data-pill>{children}</span>,
    Switch: ({ checked, disabled, onChange, 'aria-label': label }: React.ComponentProps<'input'>) => (
      <input type="checkbox" role="switch" aria-label={label} checked={Boolean(checked)} disabled={disabled} onChange={onChange} />
    ),
    Icon: () => <span data-icon />,
    Tooltip: wrap,
  };
});

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
}

const SAMPLE_SERVERS = [
  {
    id: 'fs',
    name: 'Filesystem',
    serverType: 'Local',
    transport: 'stdio',
    command: 'npx fs-mcp',
    status: 'Connected',
    enabled: true,
    startSupported: true,
  },
  {
    id: 'docs',
    name: 'Docs Remote',
    serverType: 'Remote',
    transport: 'http',
    url: 'https://docs.example/mcp',
    status: 'Stopped',
    enabled: false,
    startSupported: true,
  },
];

describe('Tools v2 (ToolsHubPage + McpSubPage)', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsStore.setState({ activePageId: 'tools.mcp', location: {} });
    mocks.getServers.mockResolvedValue(SAMPLE_SERVERS);
    mocks.enableServer.mockResolvedValue(undefined);
    mocks.disableServer.mockResolvedValue(undefined);
    mocks.stopServer.mockResolvedValue(undefined);
    mocks.loadMCPJsonConfig.mockResolvedValue({ jsonConfig: '{"mcpServers":{}}', fingerprint: 'fp1' });
    mocks.listResources.mockResolvedValue([{ uri: 'file://a' }]);
    mocks.listPrompts.mockResolvedValue([]);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('renders only the 3 remaining extension entries on ToolsHubPage without polling MCP', async () => {
    await act(async () => { root.render(<ToolsHubPage />); });
    await flush();
    expect(mocks.getServers).not.toHaveBeenCalled();
    const drills = Array.from(host.querySelectorAll('[data-drill]')).map(el => el.getAttribute('data-drill'));
    expect(drills).toEqual(['tools.web-search', 'tools.automation', 'tools.modules']);
  });

  it('filters MCP servers, opens Advanced JSON, drills into server detail, and pops back on Escape', async () => {
    await act(async () => { root.render(<McpSubPage />); });
    await flush();
    expect(host.querySelectorAll('[data-testid="mcp-server-row"]')).toHaveLength(2);

    const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(search, 'docs');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelectorAll('[data-testid="mcp-server-row"]')).toHaveLength(1);

    const jsonBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('Advanced JSON'))!;
    await act(async () => { jsonBtn.click(); });
    await flush();
    expect(host.querySelector('[data-testid="mcp-json-modal"]')).toBeTruthy();

    const rowBtn = host.querySelector<HTMLButtonElement>('[data-setting-row="mcp.docs"]')!;
    await act(async () => { rowBtn.click(); });
    await flush();
    expect(useSettingsStore.getState().location?.subPage).toBe('mcp:docs');
    expect(host.querySelector('[data-settings-v2-subpage="mcp:docs"]')).toBeTruthy();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-settings-back]')!.click();
    });
    await flush();
    expect(host.querySelector('[data-testid="mcp-settings-v2"]')).toBeTruthy();
    expect(useSettingsStore.getState().location?.subPage).toBeUndefined();
  });

  it('shows inline error with retry when opening add-server fails to load MCP JSON', async () => {
    mocks.loadMCPJsonConfig.mockRejectedValueOnce(new Error('disk error'));
    await act(async () => { root.render(<McpSubPage navigationRequestId={1} />); });
    await flush();
    const addBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('Add'))!;
    await act(async () => { addBtn.click(); });
    await flush();
    expect(host.querySelector('[role="alert"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="mcp-config-dialog"]')).toBeNull();
  });

  it('persists enabled=false via disableServer when toggling an enabled server off', async () => {
    await act(async () => { root.render(<McpSubPage />); });
    await flush();
    const toggle = host.querySelector<HTMLInputElement>('input[role="switch"][aria-label="Filesystem"]')!;
    expect(toggle.checked).toBe(true);
    await act(async () => { toggle.click(); });
    await flush();
    expect(mocks.disableServer).toHaveBeenCalledWith('fs');
  });
});
