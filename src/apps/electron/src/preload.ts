import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC_CHANNELS, type HostEventEnvelope } from './protocol';

type EventListener = (payload: unknown) => void;

const eventSubscribers = new Map<string, Set<EventListener>>();
let hostEventBridgeInstalled = false;

function ensureHostEventBridge(): void {
  if (hostEventBridgeInstalled) return;
  hostEventBridgeInstalled = true;
  ipcRenderer.on(IPC_CHANNELS.TRANSPORT_EVENT, (_event: IpcRendererEvent, envelope: HostEventEnvelope) => {
    const listeners = eventSubscribers.get(envelope.event);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      try {
        listener(envelope.payload);
      } catch (error) {
        console.error(`[FlintElectronPreload] Event listener error for '${envelope.event}':`, error);
      }
    }
  });
}

function subscribeWindowEvent<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

/**
 * Exposes the host-agnostic `FlintDesktopHostBridge` contract consumed by
 * `src/web-ui/src/infrastructure/desktop-host/*`.
 */
const desktopHostBridge = {
  host: 'electron' as const,
  protocolVersion: 1,
  platform: process.platform,

  transport: {
    invoke<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T> {
      return ipcRenderer.invoke(IPC_CHANNELS.TRANSPORT_INVOKE, command, args);
    },

    listen(event: string, listener: EventListener): () => void {
      ensureHostEventBridge();
      let set = eventSubscribers.get(event);
      if (!set) {
        set = new Set();
        eventSubscribers.set(event, set);
      }
      set.add(listener);
      return () => {
        const current = eventSubscribers.get(event);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          eventSubscribers.delete(event);
        }
      };
    },

    emit(event: string, payload?: unknown): Promise<void> {
      return ipcRenderer.invoke(IPC_CHANNELS.TRANSPORT_EMIT, event, payload);
    },

    emitTo(target: string, event: string, payload?: unknown): Promise<void> {
      return ipcRenderer.invoke(IPC_CHANNELS.TRANSPORT_EMIT_TO, target, event, payload);
    },
  },

  dialog: {
    open(options?: Record<string, unknown>): Promise<string | string[] | null> {
      return ipcRenderer.invoke(IPC_CHANNELS.DIALOG_OPEN, options);
    },
    save(options?: Record<string, unknown>): Promise<string | null> {
      return ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SAVE, options);
    },
    message(message: string, options?: Record<string, unknown>): Promise<void> {
      return ipcRenderer.invoke(IPC_CHANNELS.DIALOG_MESSAGE, message, options);
    },
  },

  path: {
    homeDir(): Promise<string> {
      return ipcRenderer.invoke(IPC_CHANNELS.PATH_HOME_DIR);
    },
    downloadDir(): Promise<string> {
      return ipcRenderer.invoke(IPC_CHANNELS.PATH_DOWNLOAD_DIR);
    },
    appDataDir(): Promise<string> {
      return ipcRenderer.invoke(IPC_CHANNELS.PATH_APP_DATA_DIR);
    },
    join(...paths: string[]): Promise<string> {
      return ipcRenderer.invoke(IPC_CHANNELS.PATH_JOIN, paths);
    },
  },

  opener: {
    openUrl(url: string): Promise<void> {
      return ipcRenderer.invoke(IPC_CHANNELS.OPENER_OPEN_URL, url);
    },
    openPath(targetPath: string): Promise<void> {
      return ipcRenderer.invoke(IPC_CHANNELS.OPENER_OPEN_PATH, targetPath);
    },
  },

  fs: {
    async readFile(targetPath: string): Promise<Uint8Array> {
      const buffer: Buffer | Uint8Array = await ipcRenderer.invoke(IPC_CHANNELS.FS_READ_FILE, targetPath);
      return buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    },
    writeFile(targetPath: string, data: Uint8Array): Promise<void> {
      return ipcRenderer.invoke(IPC_CHANNELS.FS_WRITE_FILE, targetPath, data);
    },
    writeTextFile(targetPath: string, content: string): Promise<void> {
      return ipcRenderer.invoke(IPC_CHANNELS.FS_WRITE_TEXT_FILE, targetPath, content);
    },
    exists(targetPath: string): Promise<boolean> {
      return ipcRenderer.invoke(IPC_CHANNELS.FS_EXISTS, targetPath);
    },
    mkdir(targetPath: string, options?: { recursive?: boolean }): Promise<void> {
      return ipcRenderer.invoke(IPC_CHANNELS.FS_MKDIR, targetPath, options);
    },
    readDir(targetPath: string): Promise<Array<{
      name: string;
      isFile: boolean;
      isDirectory: boolean;
      isSymlink: boolean;
      size?: number;
      mtimeMs?: number;
    }>> {
      return ipcRenderer.invoke(IPC_CHANNELS.FS_READ_DIR, targetPath);
    },
  },

  clipboard: {
    readText(): Promise<string> {
      return ipcRenderer.invoke(IPC_CHANNELS.CLIPBOARD_READ_TEXT);
    },
    writeText(text: string): Promise<void> {
      return ipcRenderer.invoke(IPC_CHANNELS.CLIPBOARD_WRITE_TEXT, text);
    },
  },

  window: {
    label: 'main',
    supportsNativeControls: true,
    show: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_SHOW),
    setFocus: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_SET_FOCUS),
    minimize: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MINIMIZE),
    maximize: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MAXIMIZE),
    unmaximize: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_UNMAXIMIZE),
    toggleMaximize: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_TOGGLE_MAXIMIZE),
    close: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CLOSE),
    isVisible: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_VISIBLE),
    isMinimized: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_MINIMIZED),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_MAXIMIZED),
    isFullscreen: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_FULLSCREEN),
    scaleFactor: (): Promise<number> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_SCALE_FACTOR),
    setZoom: (factor: number): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_SET_ZOOM, factor),
    onResized: (listener: () => void): (() => void) =>
      subscribeWindowEvent<void>(IPC_CHANNELS.WINDOW_EVENT_RESIZED, () => listener()),
    onFocusChanged: (listener: (focused: boolean) => void): (() => void) =>
      subscribeWindowEvent<boolean>(IPC_CHANNELS.WINDOW_EVENT_FOCUS, focused => listener(focused)),
  },

  log: {
    trace: (message: string) => ipcRenderer.send(IPC_CHANNELS.LOG_FORWARD, 'trace', message),
    debug: (message: string) => ipcRenderer.send(IPC_CHANNELS.LOG_FORWARD, 'debug', message),
    info: (message: string) => ipcRenderer.send(IPC_CHANNELS.LOG_FORWARD, 'info', message),
    warn: (message: string) => ipcRenderer.send(IPC_CHANNELS.LOG_FORWARD, 'warn', message),
    error: (message: string) => ipcRenderer.send(IPC_CHANNELS.LOG_FORWARD, 'error', message),
  },
};

contextBridge.exposeInMainWorld('__FLINT_DESKTOP_HOST__', desktopHostBridge);
