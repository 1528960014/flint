// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceControlSettingsPage from '../tools/DeviceControlSettingsPage';
import ExecutionSettingsPage from '../ai/ExecutionSettingsPage';
import WorkspaceSearchSection from '../development/WorkspaceSearchSection';
import { useSceneStore } from '@/app/stores/sceneStore';
import { readModelSelections } from '@/infrastructure/config/services/modelSelections';
import { activateSurface } from '@/infrastructure/peer-device/deviceSurface';

const mocks = vi.hoisted(() => {
  Object.defineProperty(window, '__TAURI__', { configurable: true, value: {} });
  return {
    invoke: vi.fn(), setConfig: vi.fn(), setEnabled: vi.fn(), getConfig: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn(),
    t: (key: string) => key,
    workspace: null as { workspaceKind: string } | null,
    computerUseEnabled: false,
    savedConcurrency: null as number | null,
  };
});
vi.mock('@/infrastructure/config/hooks', () => ({ useAIExperienceSettings: () => ({ settings: { enable_workspace_search: true }, isLoading: false, error: null, reload: vi.fn() }) }));
vi.mock('@/infrastructure/api', () => ({ globalAPI: {}, workspaceAPI: {} }));
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({ useCurrentWorkspace: () => ({ workspace: mocks.workspace }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t, i18n: { language: 'en-US' } }) }));
vi.mock('@/infrastructure/i18n', () => ({
  i18nService: { formatNumber: String },
  useI18n: () => ({ t: mocks.t, i18n: { language: 'en-US' } }),
}));
vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({ api: { invoke: mocks.invoke } }));
vi.mock('@/infrastructure/api/service-api/DesktopExternalControlAPI', () => ({
  desktopControllerSettings: async () => ({
    enabled: false, listening: false, port: 38371, endpoint: 'http://127.0.0.1:38371/v1',
    error: null, token: null, grants: [], workspaces: [],
  }),
}));
vi.mock('@/infrastructure/api/service-api/SystemAPI', () => ({ systemAPI: { getSystemInfo: async () => ({ platform: 'macos' }) } }));
vi.mock('../../../../../infrastructure/config/services/ConfigManager', () => ({ configManager: { hasCachedConfig: () => false, getCachedConfig: () => undefined,
  getConfig: mocks.getConfig,
  watch: () => () => {},
  getOptionalConfig: async (path: string) => {
    if (path === 'ai.subagent_max_concurrency') return mocks.savedConcurrency;
    if (path === 'ai.agent_model_selections') return {
      mode: { kind: 'model', model_ref: 'primary' },
      subagents: { default: { kind: 'model', model_ref: 'fast' }, builtin: {}, fork: { kind: 'inherit' } },
    };
    if (path === 'ai.agent_model_defaults') return {
      mode: 'primary',
      subagents: { default: { kind: 'fixed', model_id: 'fast' }, builtin: {}, fork: { kind: 'fixed', model_id: 'primary' } },
    };
    return true;
  },
  setConfig: mocks.setConfig,
} }));
vi.mock('../../../../../infrastructure/config/hooks/useComputerUseEnabled', () => ({ useComputerUseEnabled: () => ({ computerUseEnabled: mocks.computerUseEnabled, setComputerUseEnabled: mocks.setEnabled }) }));
vi.mock('../../../../../infrastructure/config/services/AIExperienceConfigService', () => ({ aiExperienceConfigService: { getCachedSettings: () => null, getSettingsAsync: async () => ({ enable_workspace_search: true }) } }));
vi.mock('../../../../../infrastructure/config/services/PermissionConfigService', async (original) => ({
  ...await original<typeof import('../../../../../infrastructure/config/services/PermissionConfigService')>(),
  permissionConfigService: { getConfig: async () => ({}) },
}));
vi.mock('@/infrastructure/peer-device/peerDeviceContextState', () => ({ usePeerDeviceModeOptional: () => null }));
vi.mock('@/infrastructure/confirm-dialog', () => ({ confirmDanger: vi.fn() }));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => ({}), notificationService: { dismiss: vi.fn(), success: mocks.success, error: mocks.error, info: mocks.info, warning: vi.fn() } }));
vi.mock('../../../../../infrastructure/config/components/GlobalPermissionRulesDialog', () => ({ GlobalPermissionRulesDialog: () => null }));
vi.mock('../ai/SessionTitleSection', () => ({ default: () => null }));
vi.mock('../ai/DefaultHarnessSection', () => ({ default: () => <div>default-harness-config</div> }));
vi.mock('../ai/ReviewCapacitySection', () => ({ default: () => null }));
vi.mock('../ai/ToolJsonRepairSection', () => ({ default: () => null }));
vi.mock('../tools/FingerprintBrowserSection', () => ({ default: () => null }));
vi.mock('../application/RemoteDevicesSettingsPage', () => ({ RemoteDevicesSection: () => null }));
vi.mock('../tools/AutomationSettingsPage', () => ({ AutomationSection: () => null }));
vi.mock('@openbitfun/ui', async (original) => ({
  ...await original<typeof import('@openbitfun/ui')>(),
  Select: ({ value, options, disabled, onValueChange }: { value: string; options: Array<{ value: string; label: string }>; disabled: boolean; onValueChange?: (value: string) => void }) => (
    <select value={value} disabled={disabled} onChange={event => onValueChange?.(event.target.value)}>{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
  ),
}));

let container: HTMLDivElement;
let root: Root;
const button = (label: string) => Array.from(container.querySelectorAll('button')).find(el => el.textContent === label || el.getAttribute('aria-label') === label)!;
const render = async () => { await act(async () => root.render(<DeviceControlSettingsPage />)); };

beforeEach(() => {
  mocks.workspace = null;
  mocks.savedConcurrency = null;
  mocks.computerUseEnabled = false;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.getConfig.mockReset().mockResolvedValue(null);
  mocks.setConfig.mockReset().mockResolvedValue(undefined);
  mocks.error.mockReset();
  mocks.success.mockReset();
  mocks.invoke.mockReset().mockImplementation(async (command: string, args?: { request?: { path?: string } }) => {
    if (command === 'get_config' && args?.request?.path === 'ai.allow_subagent_model_override') return true;
    if (command === 'computer_use_get_status') return { computerUseEnabled: false, accessibilityGranted: true, screenCaptureGranted: false, platformNote: null };
    return { success: true };
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

const settingsRow = (label: string) => Array.from(container.querySelectorAll('[data-openbitfun-part="row"]'))
  .find(row => row.textContent?.includes(label))!;

describe('Tool execution concurrency settings', () => {
  const concurrencyRow = () => settingsRow('config.subagentMaxConcurrency');
  const concurrencyInput = () => concurrencyRow().querySelector('input')!;

  async function editAndBlur(input: HTMLInputElement, value: string) {
    await act(async () => input.focus());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => input.blur());
  }

  it.each([
    ['50', 16],
    ['100', 16],
    ['20', 16],
    ['16', 16],
    ['12', 12],
    ['5.5', 6],
    ['0', 1],
  ])('saves subagent concurrency %s as a supported integer (%i)', async (draft, expected) => {
    await act(async () => root.render(<ExecutionSettingsPage />));
    expect(container.textContent).not.toContain('config.swarmMaxConcurrency');
    const input = concurrencyInput();
    expect(input.value).toBe('4');
    await editAndBlur(input, draft);
    expect(mocks.setConfig).toHaveBeenCalledExactlyOnceWith('ai.subagent_max_concurrency', expected);
    expect(input.value).toBe(String(expected));
    expect(concurrencyRow().querySelector('[role="status"]')?.textContent).toBe('changeStatus.saved');
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('preserves an existing value outside the current save range until it is edited', async () => {
    mocks.savedConcurrency = 50;
    await act(async () => root.render(<ExecutionSettingsPage />));
    const input = concurrencyInput();
    const hint = () => concurrencyRow().querySelector('[data-openbitfun-part="rowLabel"] button')!.getAttribute('aria-label');
    expect(input.value).toBe('16');
    expect(hint()).toContain('Saved value 50 exceeds host cap; effective limit is 16.');
    expect(mocks.setConfig).not.toHaveBeenCalled();

    await editAndBlur(input, '8');
    expect(mocks.setConfig).toHaveBeenCalledExactlyOnceWith('ai.subagent_max_concurrency', 8);
    expect(input.value).toBe('8');
    expect(hint()).not.toContain('Saved value 50');
  });

  it.each([
    [null, 4],
    [5, 5],
    [16, 16],
  ])('restores the previous concurrency (stored: %s) and exposes the host error', async (saved, previous) => {
    mocks.savedConcurrency = saved;
    mocks.setConfig.mockRejectedValue(new Error('Host rejected the concurrency setting'));
    await act(async () => root.render(<ExecutionSettingsPage />));
    const input = concurrencyInput();
    expect(input.value).toBe(String(previous));
    await editAndBlur(input, '7');
    expect(mocks.setConfig).toHaveBeenCalledExactlyOnceWith('ai.subagent_max_concurrency', 7);
    expect(input.value).toBe(String(previous));
    expect(concurrencyRow().querySelector('[role="status"]')?.textContent).toBe('changeStatus.error');
    expect(mocks.error).toHaveBeenCalledWith('messages.saveFailed: Host rejected the concurrency setting');
  });
});

describe('Fork subagent model settings', () => {
  it.each([
    ['local', { kind: 'inherit' }],
    ['legacy-peer', { kind: 'model', model_ref: 'primary' }],
  ] as const)('opens Agents and keeps fork and default models independent of the override policy on %s', async (surface, fork) => {
    activateSurface(surface);
    const before = await readModelSelections();
    expect(before.subagents.fork).toEqual(fork);
    expect(before.subagents.default).toEqual({ kind: 'model', model_ref: 'fast' });
    await act(async () => root.render(<ExecutionSettingsPage />));
    expect(button('config.forkSubagentDefaultModel')).toBeUndefined();
    expect(button('config.subagentDefaultModel')).toBeUndefined();
    const openScene = vi.spyOn(useSceneStore.getState(), 'openScene').mockImplementation(() => {});
    try {
      await act(async () => button('config.subagentModelSettings').click());
      expect(openScene).toHaveBeenCalledExactlyOnceWith('agents');
    } finally {
      openScene.mockRestore();
    }
    expect(mocks.setConfig).not.toHaveBeenCalled();

    const row = settingsRow('config.subagentModelOverride.label');
    const toggle = row.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const supported = surface === 'local';
    expect(toggle.disabled).toBe(!supported);
    expect(toggle.checked).toBe(supported);
    await act(async () => toggle.click());
    if (supported) {
      expect(mocks.setConfig.mock.calls).toEqual([['ai.allow_subagent_model_override', false]]);
      expect(toggle.checked).toBe(false);
    } else {
      expect(row.textContent).toContain('config.subagentModelOverride.unsupported');
      expect(mocks.invoke).not.toHaveBeenCalledWith('get_config', expect.objectContaining({
        request: expect.objectContaining({ path: 'ai.allow_subagent_model_override' }),
      }), undefined);
      expect(mocks.setConfig).not.toHaveBeenCalled();
    }
    expect(await readModelSelections()).toEqual(before);
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  activateSurface('local');
});

describe('Browser and desktop control settings', () => {
  beforeEach(() => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: { invoke: vi.fn() } });
  });
  afterEach(() => {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  it('places external control at the end of the page', async () => {
    await render();
    const titles = container.querySelectorAll('[data-openbitfun-part="sectionTitle"]');
    expect(titles[titles.length - 1]?.textContent).toBe('externalControl.title');
  });

  it('keeps desktop control rows compact and free of legacy OS permission prompts', async () => {
    mocks.computerUseEnabled = true;
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...args: unknown[]) => command === 'computer_use_get_status'
      ? {
          computerUseEnabled: true,
          accessibilityGranted: true,
          screenCaptureGranted: true,
          platformNote: null,
          slipwing: {
            supported: true,
            engine: 'slipwing',
            bundled: true,
            bundleVersion: '0.4.0',
            nodeAvailable: true,
            nodeSupported: true,
            nodeVersion: '22.0.0',
            running: true,
            status: 'running',
            toolCount: 12,
            defaultMode: 'background',
            shareWithAcp: false,
            dataDir: '/tmp/slipwing',
            error: null,
          },
        }
      : original(command, ...args));
    await render();
    for (const label of [
      'computerUse.enable',
      'computerUse.slipwing.defaultMode',
      'computerUse.slipwing.shareWithAcp',
      'computerUse.slipwing.status',
    ]) {
      expect(Array.from(container.querySelectorAll('[data-openbitfun-part="row"]'))
        .some(row => row.textContent?.includes(label))).toBe(true);
    }
    expect(container.textContent).not.toContain('computerSharing');
    expect(button('computerUse.openSettings')).toBeUndefined();
    expect(mocks.invoke.mock.calls.filter(([name]) => String(name).startsWith('computer_use_share'))).toHaveLength(0);
  });

  it('syncs the bundled Slipwing runtime from the status row action', async () => {
    mocks.computerUseEnabled = true;
    const slipwing = {
      supported: true,
      engine: 'slipwing',
      bundled: true,
      bundleVersion: '0.4.0',
      nodeAvailable: true,
      nodeSupported: true,
      nodeVersion: '22.0.0',
      running: false,
      status: 'stopped',
      toolCount: 12,
      defaultMode: 'background',
      shareWithAcp: false,
      dataDir: '/tmp/slipwing',
      error: null,
    };
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...args: unknown[]) => {
      if (command === 'computer_use_get_status') {
        return { computerUseEnabled: true, accessibilityGranted: true, screenCaptureGranted: true, platformNote: null, slipwing };
      }
      if (command === 'slipwing_sync_runtime') {
        return { ...slipwing, running: true, status: 'running' };
      }
      return original(command, ...args);
    });
    await render();
    await act(async () => button('computerUse.slipwing.start').click());
    expect(mocks.invoke).toHaveBeenCalledWith('slipwing_sync_runtime', { request: { restart: false } });
    expect(mocks.invoke.mock.calls.filter(([name]) => String(name).startsWith('browser_control_'))).toHaveLength(0);
  });

  it('does not report an unapplied mode or a route-only disconnect as success', async () => {
    mocks.computerUseEnabled = true;
    let routeSaved = true;
    const modeError = 'Configuration saved, but Slipwing could not apply the mode preference';
    const releaseError = 'Route forgotten; connection release not confirmed';
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'slipwing_set_default_mode') throw new Error(modeError);
      if (command === 'slipwing_browser_disconnect') {
        routeSaved = false;
        throw new Error(releaseError);
      }
      if (command === 'computer_use_get_status') return {
        computerUseEnabled: true,
        slipwing: { supported: true, bundled: true, nodeSupported: true, running: true,
          defaultMode: 'watch', defaultBrowser: 'clean', browserConnection: {
            status: routeSaved ? 'connected' : 'disconnected', connected: routeSaved, routeSaved,
          } },
      };
      return {};
    });
    await render();
    const mode = Array.from(container.querySelectorAll('select')).find(s => s.value === 'watch')!;
    await act(async () => {
      mode.value = 'record';
      mode.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(mocks.error).toHaveBeenCalledWith(modeError);
    expect(mode.value).toBe('watch');
    const toggle = container.querySelector<HTMLInputElement>('input[aria-label="computerUse.slipwing.browserConnectToggle"]')!;
    await act(async () => toggle.click());
    expect(toggle.checked).toBe(false);
    expect(container.textContent).toContain(releaseError);
    expect(mocks.success).not.toHaveBeenCalled();
  });

  it('retains an explicit unsupported state when a CLI peer rejects control commands', async () => {
    mocks.invoke.mockRejectedValue(new Error('Command is not supported on CLI peer host'));
    await render();
    expect(container.textContent).toContain('computerUse.peerUnsupported');
    expect(container.textContent).not.toContain('browserControl.');
  });

  it.each([true, false, undefined])('toggles the Chrome route and only confirms an explicit release (%s)', async released => {
    mocks.computerUseEnabled = true;
    const baseSlipwing = {
      supported: true,
      engine: 'slipwing',
      bundled: true,
      bundleVersion: '0.4.0',
      nodeAvailable: true,
      nodeSupported: true,
      nodeVersion: '22.0.0',
      running: true,
      status: 'running',
      toolCount: 14,
      defaultMode: 'background',
      defaultBrowser: 'clean',
      shareWithAcp: true,
      dataDir: '/tmp/slipwing',
      error: null,
      browserConnection: {
        status: 'disconnected',
        connected: false,
        routeSaved: false,
        session: null,
        cdpUrl: null,
        tabs: null,
        chromeInstalled: true,
        chromeRunning: true,
        remoteDebuggingReady: true,
        error: null,
      },
    };
    const connectedSlipwing = {
      ...baseSlipwing,
      browserConnection: {
        ...baseSlipwing.browserConnection,
        status: 'connected',
        connected: true,
        routeSaved: true,
        session: 'agent-desktop-web',
        tabs: 6,
      },
    };
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...args: unknown[]) => {
      if (command === 'computer_use_get_status') {
        return { computerUseEnabled: true, accessibilityGranted: false, screenCaptureGranted: false, platformNote: null, slipwing: baseSlipwing };
      }
      if (command === 'slipwing_browser_connect') {
        return connectedSlipwing;
      }
      if (command === 'slipwing_browser_disconnect') {
        return { ...baseSlipwing, browserConnection: {
          ...baseSlipwing.browserConnection, routeForgotten: released === undefined ? undefined : true,
          connectionReleased: released,
        } };
      }
      if (command === 'slipwing_set_default_browser') {
        return { ...connectedSlipwing, defaultBrowser: 'chrome' };
      }
      return original(command, ...args);
    });

    await render();
    expect(container.textContent).toContain('computerUse.slipwing.browserSectionTitle');
    expect(container.textContent).toContain('computerUse.slipwing.browserStatusDisconnected');

    const toggle = container.querySelector<HTMLInputElement>('input[aria-label="computerUse.slipwing.browserConnectToggle"]')!;
    expect(toggle.checked).toBe(false);

    // Toggle ON -> connects to Chrome
    await act(async () => { toggle.click(); });
    expect(mocks.invoke).toHaveBeenCalledWith(
      'slipwing_browser_connect',
      { request: { setAsDefault: false } },
      { timeout: 135_000, retries: 0 },
    );
    expect(container.textContent).toContain('computerUse.slipwing.browserStatusConnectedTabs');

    // Toggle OFF -> disconnects
    await act(async () => { toggle.click(); });
    expect(mocks.invoke).toHaveBeenCalledWith('slipwing_browser_disconnect');
    const confirmations = mocks.success.mock.calls.filter(([message]) => message === 'computerUse.slipwing.browserDisconnectSuccess');
    expect(confirmations).toHaveLength(released === true ? 1 : 0);
    expect(container.textContent).toContain('computerUse.slipwing.browserStatusDisconnected');
  });

  const edgeSlipwing = (browserConnection: Record<string, unknown>, defaultBrowser = 'edge') => ({
    supported: true, engine: 'slipwing', bundled: true, bundleVersion: '0.4.0',
    nodeAvailable: true, nodeSupported: true, nodeVersion: '22.0.0',
    running: true, status: 'running', toolCount: 14, defaultMode: 'background',
    defaultBrowser, shareWithAcp: true, dataDir: '/tmp/slipwing', error: null, browserConnection,
  });
  const edgeDisconnected = {
    status: 'disconnected', connected: false, routeSaved: false, session: null, cdpUrl: null, tabs: null,
    chromeInstalled: true, chromeRunning: true, remoteDebuggingReady: true,
    edgeInstalled: true, edgeRunning: true, edgeRemoteDebuggingReady: false, connectedBrowser: null, error: null,
  };
  const mockEdgeStatus = (browserConnection: Record<string, unknown>, defaultBrowser = 'edge') => {
    mocks.computerUseEnabled = true;
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...args: unknown[]) => command === 'computer_use_get_status'
      ? { computerUseEnabled: true, accessibilityGranted: true, screenCaptureGranted: true, platformNote: null, slipwing: edgeSlipwing(browserConnection, defaultBrowser) }
      : original(command, ...args));
  };

  it('shows Edge probe state and copies the edge debugging URL when Edge is the default browser', async () => {
    mockEdgeStatus(edgeDisconnected);
    await render();
    const toggle = container.querySelector<HTMLInputElement>('input[aria-label="computerUse.slipwing.browserConnectToggleEdge"]');
    expect(toggle).toBeDefined();
    expect(toggle!.checked).toBe(false);
    expect(container.textContent).toContain('computerUse.slipwing.browserEdgeNeedRemoteDebuggingDesc');
    const copy = button('computerUse.slipwing.browserCopyEdgeDebugUrl');
    expect(copy).toBeDefined();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    await act(async () => copy!.click());
    expect(writeText).toHaveBeenCalledWith('edge://inspect/#remote-debugging');
    expect(mocks.success).toHaveBeenCalledWith('computerUse.slipwing.browserEdgeDebugUrlCopied', { duration: 3500 });
  });

  it.each([
    [{ edgeInstalled: false }, 'computerUse.slipwing.browserEdgeNotInstalledDesc'],
    [{ edgeInstalled: true, edgeRunning: false }, 'computerUse.slipwing.browserEdgeNotRunningDesc'],
    [{ edgeRemoteDebuggingReady: true }, 'computerUse.slipwing.browserEdgeReadyToConnectDesc'],
  ])('reports the Edge probe gap %j as %s', async (overrides, expected) => {
    mockEdgeStatus({ ...edgeDisconnected, ...overrides });
    await render();
    expect(container.textContent).toContain(expected);
  });

  it('keeps the Chrome guidance when Edge fields are absent (older host)', async () => {
    mockEdgeStatus({ ...edgeDisconnected, edgeInstalled: undefined, edgeRunning: undefined, edgeRemoteDebuggingReady: undefined });
    await render();
    expect(container.textContent).not.toContain('computerUse.slipwing.browserEdgeNotInstalledDesc');
    expect(container.textContent).not.toContain('computerUse.slipwing.browserEdgeNotRunningDesc');
  });

  it('connects and disconnects the Edge route through the same toggle', async () => {
    mockEdgeStatus(edgeDisconnected);
    const connectedEdge = edgeSlipwing({
      ...edgeDisconnected, status: 'connected', connected: true, routeSaved: true,
      session: 'agent-desktop-web', tabs: 4, cdpUrl: 'ws://127.0.0.1:9333/devtools/browser/e',
      connectedBrowser: 'edge', edgeRemoteDebuggingReady: true,
    });
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...args: unknown[]) => {
      if (command === 'slipwing_browser_connect') return connectedEdge;
      if (command === 'slipwing_browser_disconnect') {
        return { ...edgeSlipwing(edgeDisconnected), browserConnection: { ...edgeDisconnected, routeForgotten: true, connectionReleased: true } };
      }
      return original(command, ...args);
    });
    await render();
    const toggle = container.querySelector<HTMLInputElement>('input[aria-label="computerUse.slipwing.browserConnectToggleEdge"]')!;
    await act(async () => { toggle.click(); });
    expect(mocks.invoke).toHaveBeenCalledWith('slipwing_browser_connect', { request: { setAsDefault: false } }, { timeout: 135_000, retries: 0 });
    expect(container.textContent).toContain('computerUse.slipwing.browserConnectedEdgeDesc');
    expect(mocks.success).toHaveBeenCalledWith('computerUse.slipwing.browserConnectSuccessEdge', { duration: 2500 });
    await act(async () => { toggle.click(); });
    expect(mocks.invoke).toHaveBeenCalledWith('slipwing_browser_disconnect');
    expect(mocks.success).toHaveBeenCalledWith('computerUse.slipwing.browserDisconnectSuccessEdge', { duration: 2500 });
  });

  it('hints at the Edge debugging page after Edge becomes the default browser', async () => {
    mockEdgeStatus(edgeDisconnected, 'clean');
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...args: unknown[]) => {
      if (command === 'slipwing_set_default_browser') return edgeSlipwing(edgeDisconnected, 'edge');
      return original(command, ...args);
    });
    await render();
    const browserSelect = Array.from(container.querySelectorAll('select')).find(s => s.value === 'clean')!;
    await act(async () => {
      browserSelect.value = 'edge';
      browserSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(mocks.invoke).toHaveBeenCalledWith('slipwing_set_default_browser', { request: { browser: 'edge' } });
    expect(mocks.info).toHaveBeenCalledWith('computerUse.slipwing.browserSwitchEdgeHint', { duration: 4000 });
  });
});

describe('Flashgrep settings availability', () => {
  it.each(['normal', 'remote'])('only exposes indexing for local workspaces (%s)', async (workspaceKind) => {
    mocks.workspace = { workspaceKind };
    await act(async () => root.render(<WorkspaceSearchSection />));
    expect(container.textContent?.includes('features.workspaceSearch.enable')).toBe(workspaceKind === 'normal');
  });
});
