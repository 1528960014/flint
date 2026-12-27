// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => ({
  getStatus: vi.fn(),
  install: vi.fn(),
  importLocal: vi.fn(),
  uninstall: vi.fn(),
  updateSettings: vi.fn(),
  upsertProfile: vi.fn(),
  deleteProfile: vi.fn(),
  setDefaultProfile: vi.fn(),
  launchProfile: vi.fn(),
  stopProfile: vi.fn(),
  openRuntimeDir: vi.fn(),
}));

const notifyMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock('@/infrastructure/api/service-api/FingerprintBrowserAPI', () => ({
  FINGERPRINT_BROWSER_PROGRESS_EVENT: 'fingerprint-browser:download-progress',
  fingerprintBrowserAPI: apiMock,
}));

vi.mock('@/shared/notification-system', () => ({
  notificationService: notifyMock,
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

import FingerprintBrowserSection from './FingerprintBrowserSection';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeStatus(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    useWithSlipwing: true,
    installed: true,
    kernelSource: 'managedRelease',
    kernelVersion: '150.0.7871.186',
    executablePath: 'C:/flint/runtimes/fingerprint-chromium/150.0.7871.186/chrome.exe',
    customExecutablePath: null,
    downloadMirrorPrefix: null,
    runtimeDir: 'C:/flint/runtimes/fingerprint-chromium',
    profilesDir: 'C:/flint/fingerprint-browser',
    defaultProfileId: 'agent-default',
    slipwingInjected: true,
    installing: false,
    profiles: [
      {
        id: 'agent-default',
        name: 'Agent Default',
        description: '',
        seed: 42019,
        platform: 'windows',
        brand: 'Chrome',
        disableSpoofing: [],
        createdAt: '2026-12-07T00:00:00Z',
        updatedAt: '2026-12-07T00:00:00Z',
      },
    ],
    runningInstances: [],
    engine: 'chromium',
    configuredEngine: 'chromium',
    idleTimeoutSecs: 300,
    error: null,
    ...overrides,
  };
}

describe('FingerprintBrowserSection', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('renders installed kernel status and toggles Slipwing injection', async () => {
    const initial = makeStatus();
    apiMock.getStatus.mockResolvedValueOnce(initial);
    apiMock.updateSettings.mockResolvedValueOnce(
      makeStatus({ useWithSlipwing: false, slipwingInjected: false }),
    );

    const onStatusChanged = vi.fn();
    await act(async () => {
      root.render(<FingerprintBrowserSection onStatusChanged={onStatusChanged} />);
    });

    expect(apiMock.getStatus).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('fingerprintBrowser.statusReady');
    expect(container.textContent).toContain('fingerprintBrowser.slipwingInjectedActive');

    const slipwingSwitch = container.querySelector<HTMLInputElement>(
      'input[aria-label="fingerprintBrowser.useWithSlipwing"]',
    );
    expect(slipwingSwitch).not.toBeNull();

    await act(async () => {
      slipwingSwitch!.click();
    });

    expect(apiMock.updateSettings).toHaveBeenCalledWith({ useWithSlipwing: false });
    expect(onStatusChanged).toHaveBeenCalledTimes(1);
  });

  it('triggers kernel download when not installed', async () => {
    apiMock.getStatus.mockResolvedValueOnce(
      makeStatus({ installed: false, enabled: false, slipwingInjected: false }),
    );
    apiMock.install.mockResolvedValueOnce(makeStatus());

    await act(async () => {
      root.render(<FingerprintBrowserSection />);
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const installBtn = buttons.find(btn => btn.textContent?.includes('fingerprintBrowser.install'));
    expect(installBtn).toBeDefined();

    await act(async () => {
      installBtn!.click();
    });

    expect(apiMock.install).toHaveBeenCalledWith(undefined);
    expect(notifyMock.success).toHaveBeenCalledWith(
      'fingerprintBrowser.installSuccess',
      expect.any(Object),
    );
  });

  it('shows no fallback warning when camoufox is ready', async () => {
    apiMock.getStatus.mockResolvedValueOnce(
      makeStatus({
        engine: 'camoufox',
        configuredEngine: 'camoufox',
        kernelVersion: 'v159.0-beta.48',
        executablePath: 'C:/flint/runtimes/camoufox/v159.0-beta.48/camoufox.exe',
      }),
    );

    await act(async () => {
      root.render(<FingerprintBrowserSection />);
    });

    expect(container.textContent).toContain('fingerprintBrowser.statusReady');
    expect(container.textContent).toContain('fingerprintBrowser.engineActiveDesc');
    expect(container.textContent).not.toContain('fingerprintBrowser.fallbackWarning');

    const engineSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="fingerprintBrowser.engineRow"]',
    );
    expect(engineSelect).not.toBeNull();
    expect(engineSelect!.value).toBe('camoufox');
  });

  it('warns and offers the camoufox install while falling back to chromium', async () => {
    apiMock.getStatus.mockResolvedValueOnce(
      makeStatus({ engine: 'chromium', configuredEngine: 'camoufox' }),
    );
    apiMock.install.mockResolvedValueOnce(
      makeStatus({ engine: 'camoufox', configuredEngine: 'camoufox' }),
    );

    await act(async () => {
      root.render(<FingerprintBrowserSection />);
    });

    // Fallback warning bar is shown.
    expect(container.textContent).toContain('fingerprintBrowser.fallbackWarning');
    expect(container.textContent).toContain('fingerprintBrowser.engineFallbackActiveDesc');

    // The primary action explicitly offers the Camoufox kernel install.
    const buttons = Array.from(container.querySelectorAll('button'));
    const installBtn = buttons.find(btn =>
      btn.textContent?.includes('fingerprintBrowser.installCamoufox'),
    );
    expect(installBtn).toBeDefined();
    expect(buttons.find(btn => btn.textContent?.includes('fingerprintBrowser.reinstall'))).toBeUndefined();

    await act(async () => {
      installBtn!.click();
    });
    expect(apiMock.install).toHaveBeenCalledWith(undefined);
  });

  it('switches the engine via updateSettings', async () => {
    apiMock.getStatus.mockResolvedValueOnce(
      makeStatus({ engine: 'camoufox', configuredEngine: 'camoufox' }),
    );
    apiMock.updateSettings.mockResolvedValueOnce(
      makeStatus({ engine: 'chromium', configuredEngine: 'chromium' }),
    );

    const onStatusChanged = vi.fn();
    await act(async () => {
      root.render(<FingerprintBrowserSection onStatusChanged={onStatusChanged} />);
    });

    const engineSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="fingerprintBrowser.engineRow"]',
    );
    expect(engineSelect).not.toBeNull();

    await act(async () => {
      engineSelect!.value = 'chromium';
      engineSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(apiMock.updateSettings).toHaveBeenCalledWith({ engine: 'chromium' });
    expect(onStatusChanged).toHaveBeenCalledTimes(1);
    expect(notifyMock.success).toHaveBeenCalledWith(
      'fingerprintBrowser.engineSwitched',
      expect.any(Object),
    );
  });

  it('adapts the local import hint to the configured engine', async () => {
    apiMock.getStatus.mockResolvedValueOnce(
      makeStatus({ engine: 'camoufox', configuredEngine: 'camoufox' }),
    );

    await act(async () => {
      root.render(<FingerprintBrowserSection />);
    });

    const importInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="fingerprintBrowser.localImport"]',
    );
    expect(importInput).not.toBeNull();
    // The test i18n mock returns keys verbatim, so the engine-adapted
    // placeholder surfaces as its locale key.
    expect(importInput!.placeholder).toBe('fingerprintBrowser.localImportPlaceholderCamoufox');
    expect(container.textContent).toContain('fingerprintBrowser.localImportDescCamoufox');
  });
});
