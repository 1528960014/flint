import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isDesktopRuntime,
  isElectronRuntime,
  isTauriRuntime,
  isWindowsDesktopRuntime,
  supportsNativeWindowControls,
} from './environment';

const setTauriInternals = (value: unknown) => {
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: value,
  });
};

describe('runtime environment', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('treats a plain browser as non-Tauri without native window controls', () => {
    vi.stubGlobal('window', {});

    expect(isTauriRuntime()).toBe(false);
    expect(supportsNativeWindowControls()).toBe(false);
  });

  it('requires current window metadata before enabling native window controls', () => {
    setTauriInternals({ invoke: vi.fn() });

    expect(isTauriRuntime()).toBe(true);
    expect(supportsNativeWindowControls()).toBe(false);
  });

  it('enables native window controls for a complete Tauri window runtime', () => {
    setTauriInternals({
      invoke: vi.fn(),
      metadata: {
        currentWindow: {
          label: 'main',
        },
      },
    });

    expect(isTauriRuntime()).toBe(true);
    expect(supportsNativeWindowControls()).toBe(true);
  });

  it('detects Windows only for a complete Tauri desktop runtime', () => {
    vi.stubGlobal('navigator', { platform: 'Win32', userAgent: 'Windows' });
    vi.stubGlobal('window', {});
    expect(isWindowsDesktopRuntime()).toBe(false);

    setTauriInternals({
      invoke: vi.fn(),
      metadata: { currentWindow: { label: 'main' } },
    });
    expect(isWindowsDesktopRuntime()).toBe(true);
  });

  it('recognizes Electron desktop host bridge and native window controls', () => {
    vi.stubGlobal('navigator', { platform: 'Win32', userAgent: 'Windows' });
    vi.stubGlobal('window', {
      __FLINT_DESKTOP_HOST__: {
        host: 'electron',
        transport: {
          invoke: vi.fn(),
          listen: vi.fn(),
        },
        window: {
          supportsNativeControls: true,
        },
      },
    });

    expect(isElectronRuntime()).toBe(true);
    expect(isTauriRuntime()).toBe(false);
    expect(isDesktopRuntime()).toBe(true);
    expect(supportsNativeWindowControls()).toBe(true);
    expect(isWindowsDesktopRuntime()).toBe(true);
  });
});
