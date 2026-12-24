// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MCPAPI, type MCPRemoteOAuthSessionSnapshot } from '@/infrastructure/api/service-api/MCPAPI';
import { systemAPI } from '@/infrastructure/api/service-api/SystemAPI';
import McpSettingsPage from './McpSettingsPage';

vi.mock('@/infrastructure/api/service-api/MCPAPI', () => ({
  MCPAPI: {
    getCachedServers: () => undefined,
    getServers: async () => [{
      id: 'remote', name: 'Remote MCP', status: 'NeedsAuth', serverType: 'remote',
      transport: 'streamable-http', enabled: true, autoStart: false, startSupported: true,
      oauthEnabled: true, authConfigured: false,
    }],
    loadMCPJsonConfig: async () => ({ jsonConfig: '{"mcpServers":{}}', fingerprint: 'fp' }),
    startRemoteOAuth: vi.fn(),
    getRemoteOAuthSession: vi.fn(),
  },
}));
vi.mock('@/infrastructure/api/service-api/SystemAPI', () => ({ systemAPI: { openExternal: vi.fn() } }));
vi.mock('@/infrastructure/runtime', () => ({ isDesktopRuntime: () => true }));
vi.mock('@/infrastructure/peer-device/peerDeviceContextState', () => ({ usePeerDeviceModeOptional: () => null }));
vi.mock('@/infrastructure/confirm-dialog', () => ({ confirmDanger: vi.fn() }));
vi.mock('@/infrastructure/config/components/MCPServerConfigDialog', () => ({ MCPServerConfigDialog: () => null }));
vi.mock('./SharedJsonConfigModal', () => ({ SharedJsonConfigModal: () => null }));
vi.mock('./WebSearchSettingsPage', () => ({ WebSearchSettingsSection: () => null }));
vi.mock('./ModulesPanelsSettingsPage', () => ({ ModulesPanelsSection: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const notification = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => notification }));

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(MCPAPI.getRemoteOAuthSession).mockResolvedValue(null);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root.render(<McpSettingsPage />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function pendingSession() {
  let resolve!: (snapshot: MCPRemoteOAuthSessionSnapshot) => void;
  const promise = new Promise<MCPRemoteOAuthSessionSnapshot>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function closeDialog() {
  const cancel = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
    .find((button) => button.textContent === 'actions.cancel');
  expect(cancel?.disabled).toBe(false);
  act(() => cancel!.click());
}

it.each(['dialog close', 'page unmount'])('does not launch a browser or poll when OAuth start resolves after %s', async (dismissal) => {
  const start = pendingSession();
  vi.mocked(MCPAPI.startRemoteOAuth).mockReturnValueOnce(start.promise);
  act(() => host.querySelector<HTMLButtonElement>('[data-testid="mcp-server-start"]')!.click());
  expect(MCPAPI.startRemoteOAuth).toHaveBeenCalledExactlyOnceWith({ serverId: 'remote' });
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();

  if (dismissal === 'dialog close') closeDialog();
  else act(() => root.render(null));

  await act(async () => start.resolve({
    serverId: 'remote', status: 'awaitingCallback', authorizationUrl: 'https://auth.example/authorize',
  }));
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(MCPAPI.getRemoteOAuthSession).not.toHaveBeenCalled();
  expect(systemAPI.openExternal).not.toHaveBeenCalled();
  expect(notification.success).not.toHaveBeenCalled();
});

it('does not resume polling from a stale lookup after reopening auth for the same server', async () => {
  const stale = pendingSession();
  vi.mocked(MCPAPI.getRemoteOAuthSession).mockReturnValueOnce(stale.promise);
  const auth = host.querySelector<HTMLButtonElement>('[data-testid="mcp-server-auth"]')!;
  act(() => auth.click());
  expect(MCPAPI.getRemoteOAuthSession).toHaveBeenCalledExactlyOnceWith({ serverId: 'remote' });
  closeDialog();
  await act(async () => auth.click());
  expect(MCPAPI.getRemoteOAuthSession).toHaveBeenCalledTimes(2);

  await act(async () => stale.resolve({ serverId: 'remote', status: 'awaitingCallback', message: 'Old session' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(document.querySelector('[data-testid="mcp-oauth-notice"]')).toBeNull();
  expect(MCPAPI.getRemoteOAuthSession).toHaveBeenCalledTimes(2);
});
