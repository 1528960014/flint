// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceControlSettingsPage from '../tools/DeviceControlSettingsPage';
import ExecutionSettingsPage from '../ai/ExecutionSettingsPage';
import WorkspaceSearchSection from '../development/WorkspaceSearchSection';
import { BROWSER_LINK_TARGET_STORAGE_KEY, browserLinkPreferenceStore } from '@/infrastructure/config/services/browserLinkPreference';
import { activateSurface } from '@/infrastructure/peer-device/deviceSurface';

const mocks = vi.hoisted(() => {
  Object.defineProperty(window, '__TAURI__', { configurable: true, value: {} });
  return {
    invoke: vi.fn(), setConfig: vi.fn(), setEnabled: vi.fn(), getConfig: vi.fn(), error: vi.fn(),
    t: (key: string) => key,
    workspace: null as { workspaceKind: string } | null,
    computerUseEnabled: false,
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
  getOptionalConfig: async (path: string) => {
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
vi.mock('@/shared/notification-system', () => ({ useNotification: () => ({}), notificationService: { dismiss: vi.fn(), success: vi.fn(), error: mocks.error, info: vi.fn(), warning: vi.fn() } }));
vi.mock('../../../../../infrastructure/config/components/GlobalPermissionRulesDialog', () => ({ GlobalPermissionRulesDialog: () => null }));
vi.mock('../ai/SessionTitleSection', () => ({ default: () => null }));
vi.mock('../ai/DefaultHarnessSection', () => ({ default: () => <div>default-harness-config</div> }));
vi.mock('../ai/ReviewCapacitySection', () => ({ default: () => null }));
vi.mock('../ai/ToolJsonRepairSection', () => ({ default: () => null }));
vi.mock('../ai/SubagentModelOverrideSection', () => ({ default: () => null }));
vi.mock('@openbitfun/ui', async (original) => ({
  ...await original<typeof import('@openbitfun/ui')>(),
  Select: ({ value, options, disabled, onValueChange }: { value: string; options: Array<{ value: string; label: string }>; disabled: boolean; onValueChange?: (value: string) => void }) => (
    <select value={value} disabled={disabled} onChange={event => onValueChange?.(event.target.value)}>{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
  ),
}));

const readyStatus = { cdpAvailable: false, defaultCdpSupported: true, defaultCdpEnabled: true, browserReady: true, browserKind: 'Chrome', browserVersion: '146', pageCount: 3 };
let status = { ...readyStatus };
let container: HTMLDivElement;
let root: Root;
const button = (label: string) => Array.from(container.querySelectorAll('button')).find(el => el.textContent === label || el.getAttribute('aria-label') === label)!;
const selectFor = (label: string) => Array.from(container.querySelectorAll('[data-openbitfun-part="row"]'))
  .find(row => row.querySelector('[data-openbitfun-part="rowLabel"]')?.textContent === label)
  ?.querySelector<HTMLSelectElement>('select') ?? null;
const render = async () => { await act(async () => root.render(<DeviceControlSettingsPage />)); };

beforeEach(() => {
  mocks.workspace = null;
  mocks.computerUseEnabled = false;
  browserLinkPreferenceStore.setState({ target: 'builtin' });
  localStorage.removeItem(BROWSER_LINK_TARGET_STORAGE_KEY);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  status = { ...readyStatus };
  mocks.getConfig.mockReset().mockResolvedValue(null);
  mocks.setConfig.mockReset().mockResolvedValue(undefined);
  mocks.error.mockReset();
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'computer_use_get_status') return { computerUseEnabled: false, accessibilityGranted: true, screenCaptureGranted: false, platformNote: null };
    if (command === 'browser_control_get_status') return { ...status };
    if (command === 'browser_control_list_browsers') return { options: [{ value: 'default', label: 'Default browser', installed: true }] };
    return { success: true, status: 'connected', browserKind: 'Chrome' };
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

describe('Tool execution concurrency settings', () => {
  const concurrencyInput = (label: string) => Array.from(container.querySelectorAll('[data-openbitfun-part="row"]'))
    .find(row => row.textContent?.includes(label))!.querySelector('input')!;

  async function editAndBlur(input: HTMLInputElement, value: string) {
    await act(async () => input.focus());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => input.blur());
  }

  it.each([
    ['config.subagentMaxConcurrency', 'ai.subagent_max_concurrency', '50', 32],
    ['config.swarmMaxConcurrency', 'ai.swarm_max_concurrency', '100', 64],
    ['config.subagentMaxConcurrency', 'ai.subagent_max_concurrency', '20', 20],
    ['config.subagentMaxConcurrency', 'ai.subagent_max_concurrency', '5.5', 6],
    ['config.swarmMaxConcurrency', 'ai.swarm_max_concurrency', '0', 1],
  ])('saves a supported integer for %s when entering %s / %s', async (label, path, draft, expected) => {
    await act(async () => root.render(<ExecutionSettingsPage />));
    const input = concurrencyInput(label);
    await editAndBlur(input, draft);
    expect(mocks.setConfig).toHaveBeenCalledWith(path, expected);
    expect(input.value).toBe(String(expected));
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('preserves an existing value outside the current save range until it is edited', async () => {
    mocks.getConfig.mockImplementation(async (path: string) => path === 'ai.subagent_max_concurrency' ? 50 : null);
    await act(async () => root.render(<ExecutionSettingsPage />));
    expect(concurrencyInput('config.subagentMaxConcurrency').value).toBe('50');
    expect(mocks.setConfig).not.toHaveBeenCalled();
  });

  it.each([
    ['config.subagentMaxConcurrency', 5],
    ['config.swarmMaxConcurrency', 16],
  ])('restores the saved value and exposes the host error for %s', async (label, previous) => {
    mocks.setConfig.mockRejectedValue(new Error('Host rejected the concurrency setting'));
    await act(async () => root.render(<ExecutionSettingsPage />));
    const input = concurrencyInput(label);
    await editAndBlur(input, '20');
    expect(input.value).toBe(String(previous));
    expect(mocks.error).toHaveBeenCalledWith('messages.saveFailed: Host rejected the concurrency setting');
  });
});
describe('Fork subagent model settings', () => {
  it.each([
    ['local', 'config.subagentModelInherit', 'sessionTitle.model.primary', 'ai.agent_model_selections.subagents.fork', { kind: 'model', model_ref: 'primary' }],
    ['legacy-peer', 'sessionTitle.model.primary', 'sessionTitle.model.fast', 'ai.agent_model_defaults.subagents.fork', { kind: 'fixed', model_id: 'fast' }],
  ])('loads and saves the fork model independently on %s', async (surface, initialLabel, nextLabel, path, selection) => {
    activateSurface(surface);
    await act(async () => root.render(<ExecutionSettingsPage />));
    const forkModel = button('config.forkSubagentDefaultModel');
    const defaultModel = button('config.subagentDefaultModel');
    expect(forkModel.textContent).toContain(initialLabel);
    expect(defaultModel.textContent).toContain('sessionTitle.model.fast');

    await act(async () => forkModel.click());
    const nextOption = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
      .find(option => option.textContent === nextLabel)!;
    await act(async () => nextOption.click());

    expect(mocks.setConfig.mock.calls).toEqual([[path, selection]]);
    expect(forkModel.textContent).toContain(nextLabel);
    expect(defaultModel.textContent).toContain('sessionTitle.model.fast');
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  activateSurface('local');
  browserLinkPreferenceStore.setState({ target: 'builtin' });
  localStorage.removeItem(BROWSER_LINK_TARGET_STORAGE_KEY);
});

describe('Browser and desktop control settings', () => {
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
  });
  it('localizes the browser choice and puts the single connect action next to connection status', async () => {
    await render();
    expect(selectFor('browserControl.preferredBrowser')?.querySelector('option')?.textContent).toBe('browserControl.defaultBrowser');
    const connect = button('browserControl.connect');
    expect(connect.closest('[data-openbitfun-part="row"]')?.textContent).toContain('browserControl.status');
    expect(container.textContent).toContain('browserControl.readyNotConnected');
    expect(Array.from(container.querySelectorAll('button')).filter(el => el.textContent === 'browserControl.connect')).toHaveLength(1);
    await act(async () => connect.click());
    expect(mocks.invoke).toHaveBeenCalledWith('browser_control_enable_default_cdp', expect.anything(), expect.anything());
  });

  it('gives browser setup commands a deadline beyond the backend consent budget', async () => {
    await render();
    await act(async () => button('browserControl.connect').click());
    const call = mocks.invoke.mock.calls.find(([name]) => name === 'browser_control_enable_default_cdp');
    expect(call?.[1]).toEqual({ request: { port: 9222 } });
    // Backend waits up to 60 s for the setting and 90 s for approval; the
    // default 30 s deadline used to report "Request timeout" mid-approval.
    expect((call?.[2] as { timeout: number }).timeout).toBeGreaterThan(150_000);
  });

  it('uses the existing launch path when the browser cannot reuse its current profile', async () => {
    status.defaultCdpSupported = false;
    await render();
    await act(async () => button('browserControl.connect').click());
    expect(mocks.invoke).toHaveBeenCalledWith(
      'browser_control_launch',
      { request: { port: 9222 } },
      { timeout: expect.any(Number) },
    );
    const call = mocks.invoke.mock.calls.find(([name]) => name === 'browser_control_launch');
    expect((call?.[2] as { timeout: number }).timeout).toBeGreaterThan(150_000);
    expect(mocks.invoke).not.toHaveBeenCalledWith('browser_control_enable_default_cdp', expect.anything(), expect.anything());
  });

  it.each([false, true])('revokes previous browser access before saving a new choice (disconnect fails: %s)', async (fails) => {
    const original = mocks.invoke.getMockImplementation()!;
    const order: string[] = [];
    mocks.invoke.mockImplementation(async (command: string, ...args: unknown[]) => {
      if (command === 'browser_control_list_browsers') return { options: [
        { value: 'default', label: 'Default browser', installed: true },
        { value: 'edge', label: 'Edge', installed: true },
      ] };
      if (command === 'browser_control_disconnect') {
        order.push('disconnect');
        if (fails) throw new Error('Disconnect failed');
      }
      return original(command, ...args);
    });
    mocks.setConfig.mockImplementation(async () => { order.push('save'); });
    await render();
    const select = selectFor('browserControl.preferredBrowser')!;
    await act(async () => {
      select.value = 'edge';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(order).toEqual(fails ? ['disconnect'] : ['disconnect', 'save']);
    if (fails) {
      expect(mocks.setConfig).not.toHaveBeenCalled();
      expect(select.value).toBe('default');
    } else {
      expect(mocks.setConfig).toHaveBeenCalledWith('ai.browser_control_preferred_browser', 'edge');
    }
  });

  it('keeps the selected browser visible while connected and disconnects through the existing command', async () => {
    status.cdpAvailable = true;
    await render();
    expect(selectFor('browserControl.preferredBrowser')?.disabled).toBe(true);
    expect(container.textContent).toContain('browserControl.connected');
    expect(container.textContent).toContain('Chrome · 3');
    await act(async () => button('browserControl.disconnect').click());
    expect(mocks.invoke).toHaveBeenCalledWith('browser_control_disconnect', expect.anything());
  });

  it('does not show stale connected status as current after a refresh fails', async () => {
    status.cdpAvailable = true;
    await render();
    mocks.invoke.mockRejectedValue(new Error('Host is offline'));
    await act(async () => button('browserControl.refreshStatus').click());
    const connectionRow = button('browserControl.disconnect').closest('[data-openbitfun-part="row"]');
    expect(connectionRow?.textContent).toContain('browserControl.statusUnavailable');
    expect(connectionRow?.textContent).not.toContain('browserControl.connected');
    expect(button('browserControl.disconnect').disabled).toBe(true);
    expect(button('browserControl.refreshStatus').disabled).toBe(false);
  });

  it('retains an explicit unsupported state when a CLI peer rejects control commands', async () => {
    mocks.invoke.mockRejectedValue(new Error('Command is not supported on CLI peer host'));
    await render();
    expect(container.textContent).toContain('computerUse.peerUnsupported');
    expect(container.textContent).toContain('browserControl.peerUnsupported');
    expect(selectFor('browserControl.preferredBrowser')).toBeNull();
    expect(selectFor('browserLinks.defaultTarget')?.disabled).toBe(false);
  });

  it('saves the controller link preference while host configuration is unavailable', async () => {
    mocks.getConfig.mockRejectedValue(new Error('Host is offline'));
    await render();
    expect(container.textContent).toContain('loading.failed');
    const select = selectFor('browserLinks.defaultTarget')!;
    expect(select.disabled).toBe(false);
    expect(select.value).toBe('builtin');
    mocks.invoke.mockClear();

    await act(async () => {
      select.value = 'external';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(browserLinkPreferenceStore.getState().target).toBe('external');
    expect(localStorage.getItem(BROWSER_LINK_TARGET_STORAGE_KEY)).toBe('external');
    expect(mocks.setConfig).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('hides the legacy CDP browser control section when backend commands are retired', async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...args: unknown[]) => {
      if (command === 'browser_control_get_status') {
        throw new Error('Command browser_control_get_status not found');
      }
      return original(command, ...args);
    });
    await render();
    expect(container.textContent).not.toContain('browserControl.sectionTitle');
    expect(container.textContent).not.toContain('browserControl.statusLoadFailed');
    expect(selectFor('browserControl.preferredBrowser')).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalledWith('browser_control_list_browsers');
  });
});


describe('Flashgrep settings availability', () => {
  it.each(['normal', 'remote'])('only exposes indexing for local workspaces (%s)', async (workspaceKind) => {
    mocks.workspace = { workspaceKind };
    await act(async () => root.render(<WorkspaceSearchSection />));
    expect(container.textContent?.includes('features.workspaceSearch.enable')).toBe(workspaceKind === 'normal');
  });
});
