import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startNativeWindowDragging } from './window';

const nativeWindow = vi.hoisted(() => ({
  isMaximized: vi.fn(async () => false),
  isFullscreen: vi.fn(async () => false),
  startDragging: vi.fn(async () => {}),
}));
const getDesktopWindowController = vi.hoisted(() => vi.fn(() => nativeWindow));
vi.mock('@/infrastructure/desktop-host', async () => ({
  ...await import('@/infrastructure/desktop-host/runtime'),
  getDesktopWindowController,
}));
const getCurrentWindow = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow }));

describe('native window dragging', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: vi.fn(),
        metadata: { currentWindow: { label: 'main' } },
      },
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each(['Win32', 'Linux x86_64', 'MacIntel'].flatMap(platform => [
    { platform, maximized: false, fullscreen: false },
    { platform, maximized: true, fullscreen: false },
    { platform, maximized: false, fullscreen: true },
    { platform, maximized: true, fullscreen: true },
  ]))('uses local $platform policy for maximized=$maximized/fullscreen=$fullscreen', async ({ platform, maximized, fullscreen }) => {
    vi.stubGlobal('navigator', { platform, userAgent: '' });
    nativeWindow.isMaximized.mockResolvedValue(maximized);
    nativeWindow.isFullscreen.mockResolvedValue(fullscreen);

    await startNativeWindowDragging();

    expect(getDesktopWindowController).toHaveBeenCalledOnce();
    expect(getCurrentWindow).not.toHaveBeenCalled();
    expect(nativeWindow.isMaximized).toHaveBeenCalledOnce();
    expect(nativeWindow.isFullscreen).toHaveBeenCalledOnce();
    expect(nativeWindow.startDragging).toHaveBeenCalledTimes(
      !fullscreen && (!maximized || platform === 'Win32') ? 1 : 0,
    );
  });

  it.each([
    { name: 'server', localWindow: undefined },
    { name: 'browser', localWindow: {} },
    { name: 'host without current-window metadata', localWindow: { __TAURI_INTERNALS__: { invoke: vi.fn() } } },
  ])('does not call native APIs in a $name', async ({ localWindow }) => {
    vi.stubGlobal('window', localWindow);
    vi.stubGlobal('navigator', { platform: 'Win32', userAgent: 'Windows' });

    await startNativeWindowDragging();

    expect(getDesktopWindowController).not.toHaveBeenCalled();
    expect(getCurrentWindow).not.toHaveBeenCalled();
    expect(nativeWindow.startDragging).not.toHaveBeenCalled();
  });

  it('does not fall through to Tauri APIs in Electron when preload omits startDragging', async () => {
    vi.stubGlobal('window', {
      __FLINT_DESKTOP_HOST__: {
        host: 'electron',
        transport: { invoke: vi.fn(), listen: vi.fn() },
        window: { supportsNativeControls: true },
      },
    });
    vi.stubGlobal('navigator', { platform: 'Win32', userAgent: 'Windows' });

    await expect(startNativeWindowDragging()).resolves.toBeUndefined();
    expect(getDesktopWindowController).not.toHaveBeenCalled();
    expect(getCurrentWindow).not.toHaveBeenCalled();
    expect(nativeWindow.startDragging).not.toHaveBeenCalled();
  });
});
