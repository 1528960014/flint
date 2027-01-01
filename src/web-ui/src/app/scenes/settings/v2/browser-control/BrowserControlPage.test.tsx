// @vitest-environment jsdom
import React, { act, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettingsStore } from '../../settingsStore';
import BrowserControlPage from './BrowserControlPage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getConfig: vi.fn(),
  setConfig: vi.fn(),
  getSystemInfo: vi.fn(),
  getStatus: vi.fn(),
  setLinkTarget: vi.fn(),
  setComputerUseEnabled: vi.fn(),
}));

vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({ api: { invoke: mocks.invoke } }));
vi.mock('@/infrastructure/api/service-api/SystemAPI', () => ({ systemAPI: { getSystemInfo: mocks.getSystemInfo } }));
vi.mock('@/infrastructure/api/service-api/FingerprintBrowserAPI', () => ({
  FINGERPRINT_BROWSER_PROGRESS_EVENT: 'fingerprint-progress',
  fingerprintBrowserAPI: {
    getStatus: mocks.getStatus,
    install: vi.fn(),
    uninstall: vi.fn(),
    importLocal: vi.fn(),
    updateSettings: vi.fn(),
    setDefaultProfile: vi.fn(),
    upsertProfile: vi.fn(),
    launchProfile: vi.fn(),
    stopProfile: vi.fn(),
    deleteProfile: vi.fn(),
    openRuntimeDir: vi.fn(),
  },
}));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: { getConfig: mocks.getConfig, setConfig: mocks.setConfig },
}));
vi.mock('@/infrastructure/config/services/browserLinkPreference', () => ({
  browserLinkPreferenceStore: (sel: (s: { target: string; setTarget: (v: string) => void }) => unknown) =>
    sel({ target: 'builtin', setTarget: mocks.setLinkTarget }),
}));
vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>();
  return {
    ...actual,
    useStore: (store: (sel: (s: unknown) => unknown) => unknown, sel: (s: unknown) => unknown) =>
      typeof store === 'function' ? store(sel) : actual.useStore(store, sel),
  };
});
vi.mock('@/infrastructure/config/hooks/useComputerUseEnabled', () => ({
  useComputerUseEnabled: () => ({ computerUseEnabled: true, setComputerUseEnabled: mocks.setComputerUseEnabled }),
}));
vi.mock('@/infrastructure/peer-device/peerDeviceContextState', () => ({
  usePeerDeviceModeOptional: () => ({ peerMode: { active: false, deviceId: null } }),
}));
vi.mock('@/infrastructure/runtime', () => ({ isDesktopRuntime: () => true }));
vi.mock('@/shared/utils/logger', () => ({ createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) }));
vi.mock('../../pages/tools/ExternalControlSection', () => ({
  default: () => <section className="openbitfun-config-page-section" data-testid="external-control-section" />,
}));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }) };
});
vi.mock('@openbitfun/ui', () => {
  const wrap = ({ children }: PropsWithChildren) => <>{children}</>;
  return {
    Button: ({ children, onClick, disabled }: React.ComponentProps<'button'>) => (
      <button type="button" disabled={disabled} onClick={onClick}>{children}</button>
    ),
    IconButton: ({ onClick, 'aria-label': label, disabled }: React.ComponentProps<'button'>) => (
      <button type="button" aria-label={label} disabled={disabled} onClick={onClick} />
    ),
    Input: ({ size: _s, ...props }: React.ComponentProps<'input'>) => <input {...props} />,
    Select: ({ options = [], value, onValueChange, 'aria-label': label, disabled }: {
      options: Array<{ value: string; label: string }>;
      value: string;
      onValueChange?: (v: string) => void;
      'aria-label'?: string;
      disabled?: boolean;
    }) => (
      <select aria-label={label} value={value} disabled={disabled} onChange={e => onValueChange?.(e.target.value)}>
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    ),
    Switch: ({ checked, onChange, 'aria-label': label, disabled }: React.ComponentProps<'input'>) => (
      <input type="checkbox" role="switch" aria-label={label} checked={Boolean(checked)} disabled={disabled} onChange={onChange} />
    ),
    StatusPill: ({ children }: PropsWithChildren) => <span data-pill>{children}</span>,
    Tooltip: wrap,
  };
});

async function flush() {
  for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
}

describe('Settings v2 BrowserControlPage redesign', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsStore.getState().openDestination({ pageId: 'tools.desktop-control' }, 'instant', {});
    mocks.getSystemInfo.mockResolvedValue({ platform: 'windows' });
    mocks.getConfig.mockResolvedValue(true);
    mocks.setConfig.mockResolvedValue(undefined);
    mocks.invoke.mockResolvedValue({
      computerUseEnabled: true,
      platformNote: null,
      slipwing: {
        supported: true,
        bundled: true,
        bundleVersion: '0.4.0',
        nodeSupported: true,
        nodeVersion: '22.0.0',
        running: true,
        status: 'running',
        toolCount: 12,
        defaultMode: 'background',
        defaultBrowser: 'clean',
        shareWithAcp: false,
        dataDir: '/data/slipwing',
        error: null,
        browserConnection: {
          status: 'disconnected',
          connected: false,
          routeSaved: false,
          tabs: null,
          cdpUrl: null,
          chromeInstalled: true,
          chromeRunning: true,
          remoteDebuggingReady: true,
        },
      },
    });
    mocks.getStatus.mockResolvedValue({
      engine: 'camoufox',
      configuredEngine: 'camoufox',
      installed: false,
      enabled: false,
      installing: false,
      useWithSlipwing: false,
      defaultProfileId: 'agent-default',
      runtimeDir: '/data/camoufox',
      downloadMirrorPrefix: '',
      idleTimeoutSecs: 0,
      profiles: [{ id: 'agent-default', name: 'Default', seed: 42, brand: 'Chrome', platform: 'windows' }],
      runningInstances: [],
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('renders 3 crisp .sv-card groups, single h1, zero Disclosure bars, and dynamic fingerprint drill row', async () => {
    await act(async () => { root.render(<BrowserControlPage navigationRequestId={1} />); });
    await flush();
    expect(host.querySelectorAll('.sv-group')).toHaveLength(3);
    expect(host.querySelectorAll('h1')).toHaveLength(1);
    expect(host.querySelectorAll('details')).toHaveLength(0);
    expect(host.querySelector('.sv-card .openbitfun-config-page-section')).toBeNull();
    expect(host.querySelector('[data-drill="browser.fingerprint"]')?.textContent).toContain('Camoufox · 1 个环境');
    expect(host.querySelector('[data-drill="browser.fingerprint"]')?.textContent).toContain('未安装');
    expect(host.querySelector('[data-drill="browser.externalControl"]')).toBeTruthy();

    const builtinToggle = host.querySelector<HTMLInputElement>('input[aria-label="在内置浏览器中打开链接"]')!;
    await act(async () => { builtinToggle.click(); });
    expect(mocks.setLinkTarget).toHaveBeenCalledWith('external');
  });

  it('drills into fingerprint subpage (3 cards, zero Disclosure) and pops back on Escape', async () => {
    await act(async () => { root.render(<BrowserControlPage navigationRequestId={1} />); });
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-drill="browser.fingerprint"]')!.click(); });
    await flush();
    expect(host.querySelector('[data-testid="browser-fingerprint-subpage"]')).toBeTruthy();
    expect(host.querySelectorAll('.sv-group')).toHaveLength(3);
    expect(host.querySelectorAll('details')).toHaveLength(0);
    expect(host.querySelectorAll('[data-testid="fingerprint-profile-row"]')).toHaveLength(1);

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-settings-back]')!.click(); });
    await flush();
    expect(host.querySelector('[data-testid="browser-control-settings-v2"]')).toBeTruthy();
  });

  it('drills into external-control subpage cleanly and returns via back button', async () => {
    await act(async () => { root.render(<BrowserControlPage navigationRequestId={1} />); });
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-drill="browser.externalControl"]')!.click(); });
    await flush();
    expect(host.querySelector('[data-testid="browser-external-control-subpage"]')).toBeTruthy();
    expect(host.querySelector('.sv-embedded [data-testid="external-control-section"]')).toBeTruthy();
    expect(host.querySelector('.sv-card .openbitfun-config-page-section')).toBeNull();

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-settings-back]')!.click(); });
    await flush();
    expect(host.querySelector('[data-testid="browser-control-settings-v2"]')).toBeTruthy();
  });

  it('preserves browser connection errors across the follow-up status refresh', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'slipwing_browser_connect') {
        throw new Error('Select a visible Chrome window');
      }
      return {
        computerUseEnabled: true,
        platformNote: null,
        slipwing: {
          supported: true,
          bundled: true,
          bundleVersion: '0.4.0',
          nodeSupported: true,
          nodeVersion: '22.0.0',
          running: true,
          status: 'running',
          toolCount: 12,
          defaultMode: 'background',
          defaultBrowser: 'chrome',
          shareWithAcp: false,
          dataDir: '/data/slipwing',
          error: null,
          browserConnection: {
            status: 'disconnected',
            connected: false,
            routeSaved: false,
            tabs: null,
            cdpUrl: null,
            chromeInstalled: true,
            chromeRunning: true,
            remoteDebuggingReady: true,
            error: null,
          },
        },
      };
    });

    await act(async () => { root.render(<BrowserControlPage navigationRequestId={1} />); });
    await flush();
    const connectSwitch = [...host.querySelectorAll<HTMLInputElement>('input[role="switch"]')].find(el =>
      (el.getAttribute('aria-label') || '').toLowerCase().includes('chrome'),
    );
    expect(connectSwitch).toBeTruthy();
    await act(async () => { connectSwitch!.click(); });
    await flush();
    expect(host.textContent).toContain('Select a visible Chrome window');
  });
});
