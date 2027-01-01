import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  centerWindow,
  closeDesktopWindowByLabel,
  desktopPathExists,
  emitDesktopEvent,
  emitDesktopEventTo,
  emitDesktopHostLog,
  ensureDesktopAppDataDir,
  focusDesktopWindowByLabel,
  focusWindow,
  getAppDataDir,
  getCurrentMonitorWorkArea,
  getDesktopHostBridge,
  getDesktopHostKind,
  getDesktopPathForFile,
  getDesktopWindowController,
  getDownloadDir,
  getHomeDir,
  getWindowGeometry,
  hasDesktopAppDataFullFs,
  hasDesktopAppDataReadDir,
  hasDesktopClipboardPaste,
  hasDesktopHostLogSink,
  hasDesktopNativeClipboard,
  invokeDesktopHost,
  isDesktopHostRuntime,
  isDesktopLogHostRuntime,
  isDesktopWindowVisible,
  isElectronDesktopHost,
  joinDesktopPath,
  listDesktopOpenWindows,
  listenDesktopEvent,
  lstatDesktopAppData,
  mkdirDesktopPath,
  openDesktopAuxiliaryWindow,
  openDesktopDialog,
  openExternalUrl,
  pasteDesktopClipboard,
  readDesktopAppDataDir,
  readDesktopAppDataFile,
  readDesktopClipboardText,
  saveDesktopDialog,
  setWindowAlwaysOnTop,
  setWindowBounds,
  setWindowDecorations,
  setWindowMinSize,
  setWindowPosition,
  setWindowResizable,
  setWindowSize,
  setWindowSkipTaskbar,
  setWindowTitleBarStyle,
  showDesktopMessage,
  snapDesktopWindowToCorner,
  startDesktopWindowDrag,
  startDesktopWindowResizeDrag,
  subscribeDesktopFileDrop,
  watchDesktopAppDataDir,
  writeDesktopClipboardText,
  writeDesktopFile,
  writeDesktopTextFile,
  type FlintDesktopHostBridge,
} from './index';

const tauriOpenMock = vi.hoisted(() => vi.fn());
const tauriSaveMock = vi.hoisted(() => vi.fn());
const tauriMessageMock = vi.hoisted(() => vi.fn());
const tauriHomeDirMock = vi.hoisted(() => vi.fn());
const tauriDownloadDirMock = vi.hoisted(() => vi.fn());
const tauriAppDataDirMock = vi.hoisted(() => vi.fn());
const tauriJoinMock = vi.hoisted(() => vi.fn());
const tauriOpenUrlMock = vi.hoisted(() => vi.fn());
const tauriLogInfoMock = vi.hoisted(() => vi.fn(async () => {}));
const tauriLogWarnMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: tauriOpenMock,
  save: tauriSaveMock,
  message: tauriMessageMock,
}));

vi.mock('@tauri-apps/api/path', () => ({
  homeDir: tauriHomeDirMock,
  downloadDir: tauriDownloadDirMock,
  appDataDir: tauriAppDataDirMock,
  join: tauriJoinMock,
}));

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: tauriOpenUrlMock,
}));

vi.mock('@tauri-apps/plugin-log', () => ({
  trace: vi.fn(async () => {}),
  debug: vi.fn(async () => {}),
  info: tauriLogInfoMock,
  warn: tauriLogWarnMock,
  error: vi.fn(async () => {}),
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
    // When page zoom != 100%, window.devicePixelRatio includes zoomFactor
    // (displayScale * zoomFactor) and must be preferred over OS display scaleFactor.
    vi.stubGlobal('window', { __FLINT_DESKTOP_HOST__: bridge, devicePixelRatio: 1.875 });
    await expect(dropSub.getScaleFactor()).resolves.toBe(1.875);
    dropSub.unlisten();
    expect(unlistenDrop).toHaveBeenCalledOnce();
  });

  it('routes window geometry, chrome, multi-window, and file-path calls to the Electron bridge', async () => {
    const geometry = {
      x: 120,
      y: 80,
      innerWidth: 1280,
      innerHeight: 800,
      outerWidth: 1280,
      outerHeight: 800,
      scaleFactor: 2,
      isMaximized: false,
      isDecorated: false,
    };
    const monitor = {
      position: { x: 0, y: 0 },
      size: { width: 3840, height: 2160 },
      workArea: { position: { x: 0, y: 0 }, size: { width: 3840, height: 2080 } },
      scaleFactor: 2,
    };
    const pipSummary = {
      label: 'spark-pip',
      kind: 'spark-pip' as const,
      title: 'Spark PiP',
      visible: true,
      focused: true,
      alwaysOnTop: true,
    };

    const bridge = makeElectronBridge({
      window: {
        getGeometry: vi.fn(async () => geometry),
        getCurrentMonitorWorkArea: vi.fn(async () => monitor),
        setBounds: vi.fn(async () => {}),
        setSize: vi.fn(async () => {}),
        setPosition: vi.fn(async () => {}),
        setMinSize: vi.fn(async () => {}),
        setResizable: vi.fn(async () => {}),
        setDecorations: vi.fn(async () => {}),
        setSkipTaskbar: vi.fn(async () => {}),
        setAlwaysOnTop: vi.fn(async () => {}),
        setTitleBarStyle: vi.fn(async () => {}),
        center: vi.fn(async () => {}),
        setFocus: vi.fn(async () => {}),
        openAuxiliaryWindow: vi.fn(async () => pipSummary),
        closeWindowByLabel: vi.fn(async () => true),
        focusWindowByLabel: vi.fn(async () => true),
        listOpenWindows: vi.fn(async () => [pipSummary]),
        snapWindowToCorner: vi.fn(async () => true),
        getPathForFile: vi.fn(() => '/abs/dropped/file.txt'),
      },
    });
    vi.stubGlobal('window', { __FLINT_DESKTOP_HOST__: bridge });

    await expect(getWindowGeometry()).resolves.toEqual(geometry);
    await expect(getCurrentMonitorWorkArea()).resolves.toEqual(monitor);
    await setWindowBounds({ x: 10, y: 20, width: 480, height: 680, unit: 'physical' });
    await setWindowSize({ width: 480, height: 680, unit: 'physical' });
    await setWindowPosition({ x: 10, y: 20, unit: 'physical' });
    await setWindowMinSize(null);
    await setWindowMinSize({ width: 400, height: 500, unit: 'logical' });
    await setWindowResizable(true);
    await setWindowDecorations(false);
    await setWindowSkipTaskbar(true);
    await setWindowAlwaysOnTop(true);
    await setWindowTitleBarStyle('overlay');
    await centerWindow();
    await focusWindow();

    await expect(openDesktopAuxiliaryWindow({ label: 'spark-pip', kind: 'spark-pip' })).resolves.toEqual(pipSummary);
    await expect(focusDesktopWindowByLabel('spark-pip')).resolves.toBe(true);
    await expect(snapDesktopWindowToCorner('spark-pip', 'tr')).resolves.toBe(true);
    await expect(listDesktopOpenWindows()).resolves.toEqual([pipSummary]);
    await expect(closeDesktopWindowByLabel('spark-pip')).resolves.toBe(true);

    const fakeFile = { name: 'file.txt' } as unknown as File;
    expect(getDesktopPathForFile(fakeFile)).toBe('/abs/dropped/file.txt');

    expect(bridge.window?.setBounds).toHaveBeenCalledWith({ x: 10, y: 20, width: 480, height: 680, unit: 'physical' });
    expect(bridge.window?.setSize).toHaveBeenCalledWith({ width: 480, height: 680, unit: 'physical' });
    expect(bridge.window?.setPosition).toHaveBeenCalledWith({ x: 10, y: 20, unit: 'physical' });
    expect(bridge.window?.setMinSize).toHaveBeenNthCalledWith(1, null);
    expect(bridge.window?.setMinSize).toHaveBeenNthCalledWith(2, { width: 400, height: 500, unit: 'logical' });
    expect(bridge.window?.setResizable).toHaveBeenCalledWith(true);
    expect(bridge.window?.setDecorations).toHaveBeenCalledWith(false);
    expect(bridge.window?.setSkipTaskbar).toHaveBeenCalledWith(true);
    expect(bridge.window?.setAlwaysOnTop).toHaveBeenCalledWith(true);
    expect(bridge.window?.setTitleBarStyle).toHaveBeenCalledWith('overlay');
    expect(bridge.window?.center).toHaveBeenCalledOnce();
    expect(bridge.window?.setFocus).toHaveBeenCalledOnce();
  });

  it('does not fall through to Tauri when optional Electron window methods are omitted', async () => {
    const bridge = makeElectronBridge({
      window: {
        supportsNativeControls: true,
      },
    });
    vi.stubGlobal('window', { __FLINT_DESKTOP_HOST__: bridge });

    await expect(startDesktopWindowDrag()).resolves.toBeUndefined();
    await expect(startDesktopWindowResizeDrag('East')).resolves.toBeUndefined();
    await expect(isDesktopWindowVisible()).resolves.toBe(true);
  });

  it('routes AppData fs/watch, logger sink, and window controller focus/drag calls through desktop-host', async () => {
    const infoSpy = vi.fn();
    const focusUnlisten = vi.fn();
    const startDragSpy = vi.fn(async () => {});
    let focusCb: ((focused: boolean) => void) | undefined;
    const bridge = makeElectronBridge({
      path: {
        homeDir: vi.fn(async () => '/Users/electron'),
        downloadDir: vi.fn(async () => '/Users/electron/Downloads'),
        appDataDir: vi.fn(async () => '/Users/electron/AppData'),
        join: vi.fn(async (...parts: string[]) => parts.join('/')),
      },
      fs: {
        exists: vi.fn(async () => false),
        mkdir: vi.fn(async () => {}),
        readDir: vi.fn(async () => [
          { name: 'custom.json', isFile: true, isDirectory: false, isSymlink: false, size: 12, mtimeMs: 100 },
        ]),
        readFile: vi.fn(async () => new TextEncoder().encode('{}')),
      },
      log: {
        info: infoSpy,
      },
      window: {
        startDragging: startDragSpy,
        onFocusChanged: vi.fn(cb => {
          focusCb = cb;
          return focusUnlisten;
        }),
      },
    });
    vi.stubGlobal('window', { __FLINT_DESKTOP_HOST__: bridge });

    expect(hasDesktopAppDataReadDir()).toBe(true);
    expect(hasDesktopAppDataFullFs()).toBe(true);
    await expect(getAppDataDir()).resolves.toBe('/Users/electron/AppData');
    await ensureDesktopAppDataDir('themes');
    expect(bridge.fs?.mkdir).toHaveBeenCalledWith('/Users/electron/AppData/themes', { recursive: true });
    await expect(lstatDesktopAppData('themes')).resolves.toBeNull();
    await expect(readDesktopAppDataDir('themes')).resolves.toHaveLength(1);
    const bytes = await readDesktopAppDataFile('themes/custom.json');
    expect(new TextDecoder().decode(bytes)).toBe('{}');
    expect(bridge.fs?.readFile).toHaveBeenCalledWith('/Users/electron/AppData/themes/custom.json');
    await expect(watchDesktopAppDataDir('themes', () => {})).resolves.toBeNull();

    expect(hasDesktopHostLogSink()).toBe(true);
    expect(isDesktopLogHostRuntime()).toBe(true);
    expect(emitDesktopHostLog('info', 'hello electron')).toBe(true);
    expect(infoSpy).toHaveBeenCalledWith('hello electron');
    expect(tauriLogInfoMock).not.toHaveBeenCalled();

    const controller = getDesktopWindowController();
    await controller.startDragging();
    expect(startDragSpy).toHaveBeenCalledOnce();
    const receivedFocus: boolean[] = [];
    const unsub = await controller.onFocusChanged(focused => receivedFocus.push(focused));
    focusCb?.(true);
    expect(receivedFocus).toEqual([true]);
    unsub();
    expect(focusUnlisten).toHaveBeenCalledOnce();
  });

  it('routes desktop-host log calls to Tauri plugin-log when __TAURI_INTERNALS__ is present and returns false on web', async () => {
    expect(hasDesktopHostLogSink()).toBe(false);
    expect(isDesktopLogHostRuntime()).toBe(false);
    expect(emitDesktopHostLog('warn', 'web warning')).toBe(false);
    expect(tauriLogWarnMock).not.toHaveBeenCalled();

    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: vi.fn() } });
    expect(hasDesktopHostLogSink()).toBe(true);
    expect(isDesktopLogHostRuntime()).toBe(true);
    expect(emitDesktopHostLog('warn', 'tauri warning')).toBe(true);
    await vi.waitFor(() => {
      expect(tauriLogWarnMock).toHaveBeenCalledWith('tauri warning');
    });
  });

  it('detects clipboard and log sinks accurately under __FLINT_DESKTOP_HOST__', () => {
    const bridgeWithoutExtras = makeElectronBridge();
    vi.stubGlobal('window', { __FLINT_DESKTOP_HOST__: bridgeWithoutExtras });

    expect(hasDesktopNativeClipboard()).toBe(false);
    expect(hasDesktopHostLogSink()).toBe(false);
    expect(isDesktopLogHostRuntime()).toBe(true);
    expect(emitDesktopHostLog('info', 'no-sink')).toBe(false);

    const throwingWarn = vi.fn(() => {
      throw new Error('sink failed');
    });
    const bridgeWithClipboardAndLog = makeElectronBridge({
      clipboard: {
        writeText: vi.fn(async () => {}),
      },
      log: {
        warn: throwingWarn,
      },
    });
    vi.stubGlobal('window', { __FLINT_DESKTOP_HOST__: bridgeWithClipboardAndLog });

    expect(hasDesktopNativeClipboard()).toBe(true);
    expect(hasDesktopHostLogSink()).toBe(true);
    expect(isDesktopLogHostRuntime()).toBe(true);
    expect(emitDesktopHostLog('warn', 'boom')).toBe(false);
    expect(throwingWarn).toHaveBeenCalledWith('boom');
  });

  it('uses writeDesktopTextFile direct method when available and falls back to UTF-8 writeFile', async () => {
    const writeTextFileSpy = vi.fn(async () => {});
    const writeFileSpy = vi.fn(async () => {});

    vi.stubGlobal('window', {
      __FLINT_DESKTOP_HOST__: makeElectronBridge({
        fs: { writeTextFile: writeTextFileSpy, writeFile: writeFileSpy },
      }),
    });
    await writeDesktopTextFile('/tmp/hello.txt', 'hello');
    expect(writeTextFileSpy).toHaveBeenCalledWith('/tmp/hello.txt', 'hello');
    expect(writeFileSpy).not.toHaveBeenCalled();

    vi.stubGlobal('window', {
      __FLINT_DESKTOP_HOST__: makeElectronBridge({
        fs: { writeFile: writeFileSpy },
      }),
    });
    await writeDesktopTextFile('/tmp/fallback.txt', 'world');
    expect(writeFileSpy).toHaveBeenCalledOnce();
    const [writtenPath, writtenBytes] = writeFileSpy.mock.calls[0] as unknown as [string, Uint8Array];
    expect(writtenPath).toBe('/tmp/fallback.txt');
    expect(new TextDecoder().decode(writtenBytes)).toBe('world');
  });

  it('surfaces readDesktopAppDataFile errors when Electron bridge fs/path APIs are missing or reject', async () => {
    vi.stubGlobal('window', {
      __FLINT_DESKTOP_HOST__: makeElectronBridge(),
    });
    await expect(readDesktopAppDataFile('themes/custom.json')).rejects.toThrow(
      'Desktop host readFile API is unavailable',
    );

    vi.stubGlobal('window', {
      __FLINT_DESKTOP_HOST__: makeElectronBridge({
        fs: { readFile: vi.fn(async () => new Uint8Array()) },
      }),
    });
    await expect(readDesktopAppDataFile('themes/custom.json')).rejects.toThrow(
      'Desktop host AppData path API is unavailable',
    );

    vi.stubGlobal('window', {
      __FLINT_DESKTOP_HOST__: makeElectronBridge({
        path: {
          homeDir: vi.fn(async () => '/h'),
          downloadDir: vi.fn(async () => '/d'),
          appDataDir: vi.fn(async () => '/appdata'),
          join: vi.fn(async (...parts: string[]) => parts.join('/')),
        },
        fs: {
          readFile: vi.fn(async () => {
            throw new Error('ENOENT');
          }),
        },
      }),
    });
    await expect(readDesktopAppDataFile('themes/missing.json')).rejects.toThrow('ENOENT');
  });

  it('routes openExternalUrl to Electron opener vs Tauri plugin-opener without cross-fallback', async () => {
    const electronOpenUrl = vi.fn(async () => {});
    vi.stubGlobal('window', {
      __FLINT_DESKTOP_HOST__: makeElectronBridge({
        opener: { openUrl: electronOpenUrl },
      }),
    });
    await openExternalUrl('https://electron.example.com');
    expect(electronOpenUrl).toHaveBeenCalledWith('https://electron.example.com');
    expect(tauriOpenUrlMock).not.toHaveBeenCalled();

    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: vi.fn() } });
    await openExternalUrl('https://tauri.example.com');
    expect(tauriOpenUrlMock).toHaveBeenCalledWith('https://tauri.example.com');
    expect(electronOpenUrl).toHaveBeenCalledTimes(1);
  });

  it('guards dynamic Tauri window imports when Electron window methods are omitted', async () => {
    vi.stubGlobal('window', {
      __FLINT_DESKTOP_HOST__: makeElectronBridge({ window: {} }),
      screenX: 10,
      screenY: 20,
      innerWidth: 800,
      innerHeight: 600,
      outerWidth: 816,
      outerHeight: 639,
      devicePixelRatio: 1.5,
    });

    await expect(getWindowGeometry()).resolves.toMatchObject({
      x: 10,
      y: 20,
      innerWidth: 800,
      innerHeight: 600,
      scaleFactor: 1.5,
    });
    await expect(getCurrentMonitorWorkArea()).resolves.toBeNull();
    await expect(setWindowSize({ width: 500, height: 400, unit: 'logical' })).resolves.toBeUndefined();
    await expect(setWindowPosition({ x: 0, y: 0, unit: 'logical' })).resolves.toBeUndefined();
    await expect(setWindowBounds({ x: 0, y: 0, width: 500, height: 400 })).resolves.toBeUndefined();
    await expect(setWindowMinSize(null)).resolves.toBeUndefined();
    await expect(setWindowResizable(true)).resolves.toBeUndefined();
    await expect(setWindowDecorations(false)).resolves.toBeUndefined();
    await expect(setWindowSkipTaskbar(true)).resolves.toBeUndefined();
    await expect(setWindowAlwaysOnTop(true)).resolves.toBeUndefined();
    await expect(setWindowTitleBarStyle('overlay')).resolves.toBeUndefined();
    await expect(centerWindow()).resolves.toBeUndefined();
    await expect(focusWindow()).resolves.toBeUndefined();
  });

  it('bridges pasteDesktopClipboard to Electron and returns false when unavailable', async () => {
    await expect(pasteDesktopClipboard()).resolves.toBe(false);
    expect(hasDesktopClipboardPaste()).toBe(false);

    const bridgeWithoutPaste = makeElectronBridge({
      clipboard: {
        readText: vi.fn(async () => ''),
      },
    });
    vi.stubGlobal('window', { __FLINT_DESKTOP_HOST__: bridgeWithoutPaste });
    expect(hasDesktopClipboardPaste()).toBe(false);
    await expect(pasteDesktopClipboard()).resolves.toBe(false);

    const pasteSpy = vi.fn(async () => true);
    const bridgeWithPaste = makeElectronBridge({
      clipboard: {
        paste: pasteSpy,
      },
    });
    vi.stubGlobal('window', { __FLINT_DESKTOP_HOST__: bridgeWithPaste });
    expect(hasDesktopNativeClipboard()).toBe(true);
    expect(hasDesktopClipboardPaste()).toBe(true);
    await expect(pasteDesktopClipboard()).resolves.toBe(true);
    expect(pasteSpy).toHaveBeenCalledOnce();

    pasteSpy.mockResolvedValueOnce(false);
    await expect(pasteDesktopClipboard()).resolves.toBe(false);
  });
});
