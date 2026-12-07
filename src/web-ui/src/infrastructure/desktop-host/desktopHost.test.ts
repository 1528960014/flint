import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  desktopPathExists,
  emitDesktopEvent,
  emitDesktopEventTo,
  getDesktopHostBridge,
  getDesktopHostKind,
  getDownloadDir,
  getHomeDir,
  hasDesktopNativeClipboard,
  invokeDesktopHost,
  isDesktopHostRuntime,
  isDesktopWindowVisible,
  isElectronDesktopHost,
  joinDesktopPath,
  listenDesktopEvent,
  mkdirDesktopPath,
  openDesktopDialog,
  openExternalUrl,
  readDesktopClipboardText,
  saveDesktopDialog,
  showDesktopMessage,
  startDesktopWindowDrag,
  subscribeDesktopFileDrop,
  writeDesktopClipboardText,
  writeDesktopFile,
  type FlintDesktopHostBridge,
} from './index';

const tauriOpenMock = vi.hoisted(() => vi.fn());
const tauriSaveMock = vi.hoisted(() => vi.fn());
const tauriMessageMock = vi.hoisted(() => vi.fn());
const tauriHomeDirMock = vi.hoisted(() => vi.fn());
const tauriDownloadDirMock = vi.hoisted(() => vi.fn());
const tauriJoinMock = vi.hoisted(() => vi.fn());
const tauriOpenUrlMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: tauriOpenMock,
  save: tauriSaveMock,
  message: tauriMessageMock,
}));

vi.mock('@tauri-apps/api/path', () => ({
  homeDir: tauriHomeDirMock,
  downloadDir: tauriDownloadDirMock,
  join: tauriJoinMock,
}));

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: tauriOpenUrlMock,
}));

function makeElectronBridge(overrides: Partial<FlintDesktopHostBridge> = {}): FlintDesktopHostBridge {
  return {
    host: 'electron',
    protocolVersion: 1,
    transport: {
      invoke: vi.fn(),
      listen: vi.fn(() => () => {}),
    },
    dialog: {
      open: vi.fn(async () => '/electron/selected'),
      save: vi.fn(async () => '/electron/saved.md'),
      message: vi.fn(async () => {}),
    },
    path: {
      homeDir: vi.fn(async () => '/Users/electron'),
      downloadDir: vi.fn(async () => '/Users/electron/Downloads'),
      join: vi.fn(async (...parts: string[]) => parts.join('/')),
    },
    opener: {
      openUrl: vi.fn(async () => {}),
    },
    ...overrides,
  };
}

describe('desktop-host facade', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('window', {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('detects web, tauri, and electron host runtimes cleanly', () => {
    expect(getDesktopHostKind()).toBe('web');
    expect(isDesktopHostRuntime()).toBe(false);
    expect(isElectronDesktopHost()).toBe(false);
    expect(getDesktopHostBridge()).toBeUndefined();

    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: vi.fn() } });
    expect(getDesktopHostKind()).toBe('tauri');
    expect(isDesktopHostRuntime()).toBe(true);
    expect(isElectronDesktopHost()).toBe(false);

    const bridge = makeElectronBridge();
    vi.stubGlobal('window', { __FLINT_DESKTOP_HOST__: bridge });
    expect(getDesktopHostKind()).toBe('electron');
    expect(isDesktopHostRuntime()).toBe(true);
    expect(isElectronDesktopHost()).toBe(true);
    expect(getDesktopHostBridge()).toBe(bridge);
  });

  it('routes dialog, path, and opener calls to the Electron bridge when present', async () => {
    const bridge = makeElectronBridge();
    vi.stubGlobal('window', { __FLINT_DESKTOP_HOST__: bridge });

    await expect(openDesktopDialog({ directory: true, title: 'Pick' })).resolves.toBe('/electron/selected');
    await expect(saveDesktopDialog({ title: 'Save' })).resolves.toBe('/electron/saved.md');
    await showDesktopMessage('Saved', { kind: 'info' });
    await expect(getHomeDir()).resolves.toBe('/Users/electron');
    await expect(getDownloadDir()).resolves.toBe('/Users/electron/Downloads');
    await expect(joinDesktopPath('/Users/electron', '.ssh')).resolves.toBe('/Users/electron/.ssh');
    await openExternalUrl('https://flint.dev');

    expect(bridge.dialog?.open).toHaveBeenCalledWith({ directory: true, title: 'Pick' });
    expect(bridge.dialog?.save).toHaveBeenCalledWith({ title: 'Save' });
    expect(bridge.dialog?.message).toHaveBeenCalledWith('Saved', { kind: 'info' });
    expect(bridge.opener?.openUrl).toHaveBeenCalledWith('https://flint.dev');
    expect(tauriOpenMock).not.toHaveBeenCalled();
    expect(tauriSaveMock).not.toHaveBeenCalled();
    expect(tauriHomeDirMock).not.toHaveBeenCalled();
    expect(tauriOpenUrlMock).not.toHaveBeenCalled();
  });

  it('falls back to Tauri plugins when no Electron bridge is installed', async () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: vi.fn() } });
    tauriOpenMock.mockResolvedValueOnce('/tauri/folder');
    tauriSaveMock.mockResolvedValueOnce('/tauri/out.pdf');
    tauriHomeDirMock.mockResolvedValueOnce('/Users/tauri');
    tauriDownloadDirMock.mockResolvedValueOnce('/Users/tauri/Downloads');
    tauriJoinMock.mockResolvedValueOnce('/Users/tauri/.ssh');

    await expect(openDesktopDialog({ directory: true })).resolves.toBe('/tauri/folder');
    await expect(saveDesktopDialog({ defaultPath: 'out.pdf' })).resolves.toBe('/tauri/out.pdf');
    await showDesktopMessage('Done');
    await expect(getHomeDir()).resolves.toBe('/Users/tauri');
    await expect(getDownloadDir()).resolves.toBe('/Users/tauri/Downloads');
    await expect(joinDesktopPath('/Users/tauri', '.ssh')).resolves.toBe('/Users/tauri/.ssh');
    await openExternalUrl('https://example.com');

    expect(tauriOpenMock).toHaveBeenCalledOnce();
    expect(tauriSaveMock).toHaveBeenCalledOnce();
    expect(tauriMessageMock).toHaveBeenCalledWith('Done', undefined);
    expect(tauriOpenUrlMock).toHaveBeenCalledWith('https://example.com');
  });

  it('uses safe window.open fallback on plain web and rejects unsafe protocols', async () => {
    const openSpy = vi.fn();
    vi.stubGlobal('window', { open: openSpy });

    await openExternalUrl('https://example.com/docs');
    expect(openSpy).toHaveBeenCalledWith('https://example.com/docs', '_blank', 'noopener,noreferrer');

    await expect(openExternalUrl('javascript:alert(1)')).rejects.toThrow(
      'This URL cannot be opened in the web client',
    );
  });

  it('routes fs, events, clipboard, invoke, and window calls to the Electron bridge', async () => {
    const receivedEvents: unknown[] = [];
    const receivedDrops: unknown[] = [];
    const unlistenEvent = vi.fn();
    const unlistenDrop = vi.fn();
    let eventCb: ((payload: unknown) => void) | undefined;
    let dropCb: ((payload: unknown) => void) | undefined;

    const bridge = makeElectronBridge({
      transport: {
        invoke: vi.fn(async () => ({ ok: true })),
        listen: vi.fn((_event, cb) => {
          eventCb = cb;
          return unlistenEvent;
        }),
        emit: vi.fn(async () => {}),
        emitTo: vi.fn(async () => {}),
      },
      fs: {
        writeFile: vi.fn(async () => {}),
        exists: vi.fn(async () => true),
        mkdir: vi.fn(async () => {}),
      },
      clipboard: {
        readText: vi.fn(async () => 'clip-text'),
        writeText: vi.fn(async () => {}),
      },
      window: {
        isVisible: vi.fn(async () => true),
        startDragging: vi.fn(async () => {}),
        scaleFactor: vi.fn(async () => 2),
        onDragDropEvent: vi.fn(cb => {
          dropCb = cb as (payload: unknown) => void;
          return unlistenDrop;
        }),
      },
    });
    vi.stubGlobal('window', { __FLINT_DESKTOP_HOST__: bridge });

    await expect(invokeDesktopHost('get_config', { request: { path: 'x' } })).resolves.toEqual({ ok: true });
    const stopEvent = await listenDesktopEvent('test://evt', payload => receivedEvents.push(payload));
    eventCb?.({ n: 1 });
    expect(receivedEvents).toEqual([{ n: 1 }]);
    stopEvent();
    expect(unlistenEvent).toHaveBeenCalledOnce();

    await emitDesktopEvent('test://emit', { a: 1 });
    await emitDesktopEventTo('main', 'test://emit-to', { b: 2 });
    expect(bridge.transport.emit).toHaveBeenCalledWith('test://emit', { a: 1 });
    expect(bridge.transport.emitTo).toHaveBeenCalledWith('main', 'test://emit-to', { b: 2 });

    await writeDesktopFile('/tmp/a.bin', new Uint8Array([1, 2]));
    await expect(desktopPathExists('/tmp/a.bin')).resolves.toBe(true);
    await mkdirDesktopPath('/tmp/dir', { recursive: true });
    expect(bridge.fs?.writeFile).toHaveBeenCalledOnce();
    expect(bridge.fs?.mkdir).toHaveBeenCalledWith('/tmp/dir', { recursive: true });

    expect(hasDesktopNativeClipboard()).toBe(true);
    await expect(readDesktopClipboardText()).resolves.toBe('clip-text');
    await writeDesktopClipboardText('next');
    expect(bridge.clipboard?.writeText).toHaveBeenCalledWith('next');

    await expect(isDesktopWindowVisible()).resolves.toBe(true);
    await startDesktopWindowDrag();
    expect(bridge.window?.startDragging).toHaveBeenCalledOnce();

    const dropSub = await subscribeDesktopFileDrop(payload => receivedDrops.push(payload));
    dropCb?.({ type: 'leave' });
    expect(receivedDrops).toEqual([{ type: 'leave' }]);
    await expect(dropSub.getScaleFactor()).resolves.toBe(2);
    dropSub.unlisten();
    expect(unlistenDrop).toHaveBeenCalledOnce();
  });
});
