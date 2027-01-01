import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import {
  decodeBootstrapArg,
  IPC_CHANNELS,
  type HostEventEnvelope,
  type MonitorWorkAreaPayload,
  type OpenAuxiliaryWindowPayload,
  type StartupBootstrapPayload,
  type TransportInvokeResponse,
  type WindowBoundsPayload,
  type WindowCorner,
  type WindowGeometryPayload,
  type WindowPositionPayload,
  type WindowResizeDirection,
  type WindowSizePayload,
  type WindowSummaryPayload,
  type WindowTitleBarStyle,
} from './protocol.ts';

type EventListener = (payload: unknown) => void;

interface FileDropCoordinates {
  /** Physical pixels, also understood by older renderers. */
  position: { x: number; y: number };
  /** Original DOM client coordinates when supplied by Electron. */
  clientPosition?: { x: number; y: number };
}

export type PreloadFileDropPayload =
  | ({ type: 'enter'; paths: string[] } & FileDropCoordinates)
  | ({ type: 'over' } & FileDropCoordinates)
  | ({ type: 'drop'; paths: string[] } & FileDropCoordinates)
  | { type: 'leave' };

export interface PreloadIpcLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  send(channel: string, ...args: unknown[]): void;
  on(channel: string, listener: (event: IpcRendererEvent, ...args: unknown[]) => void): unknown;
  removeListener(
    channel: string,
    listener: (event: IpcRendererEvent, ...args: unknown[]) => void,
  ): unknown;
}

export interface PreloadWindowTargetLike {
  devicePixelRatio?: number;
  innerWidth?: number;
  innerHeight?: number;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): void;
}

export interface PreloadBridgeDeps {
  ipc: PreloadIpcLike;
  getPathForFile?: (file: File) => string;
  win?: PreloadWindowTargetLike;
  argv?: string[];
  platform?: NodeJS.Platform;
}

export interface StructuredInvokeError extends Error {
  code?: number | string;
  data?: unknown;
  details?: unknown;
}

export function reconstructInvokeError(response: {
  error: string;
  code?: number | string;
  data?: unknown;
}): StructuredInvokeError {
  const err = new Error(response.error) as StructuredInvokeError;
  if (response.code !== undefined) {
    err.code = response.code;
  }
  if (response.data !== undefined) {
    err.data = response.data;
    err.details = response.data;
  }
  return err;
}

function resolveCurrentWindowLabel(argv: string[] = process.argv): string {
  const prefix = '--flint-window-label=';
  try {
    const list = Array.isArray(argv) ? argv : [];
    const match = list.find(arg => typeof arg === 'string' && arg.startsWith(prefix));
    if (match) {
      const parsed = match.slice(prefix.length).trim();
      if (parsed.length > 0) {
        return parsed;
      }
    }
  } catch {
    // Fallback to default main window label when process.argv is unavailable.
  }
  return 'main';
}

function defaultResolvePathForFile(file: File): string {
  try {
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      const resolved = webUtils.getPathForFile(file);
      if (typeof resolved === 'string' && resolved.length > 0) {
        return resolved;
      }
    }
  } catch {
    // Non-native or synthetic File objects may throw in webUtils.getPathForFile.
  }
  const legacyPath = (file as File & { path?: unknown }).path;
  return typeof legacyPath === 'string' ? legacyPath : '';
}

function extractDroppedFilePaths(
  dataTransfer: DataTransfer | null | undefined,
  resolvePath: (file: File) => string,
): string[] {
  if (!dataTransfer?.files || dataTransfer.files.length === 0) {
    return [];
  }
  const paths: string[] = [];
  for (let i = 0; i < dataTransfer.files.length; i += 1) {
    const file = dataTransfer.files.item(i);
    if (!file) continue;
    const resolved = resolvePath(file);
    if (resolved) {
      paths.push(resolved);
    }
  }
  return paths;
}

function isExternalFileDrag(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes('Files');
}

function toPhysicalDragPosition(
  event: DragEvent,
  win?: PreloadWindowTargetLike,
): { x: number; y: number } {
  const rawDpr = win?.devicePixelRatio;
  const dpr = typeof rawDpr === 'number' && Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1;
  return {
    x: event.clientX * dpr,
    y: event.clientY * dpr,
  };
}

export function createDesktopHostBridge(deps: PreloadBridgeDeps) {
  const { ipc } = deps;
  const resolvePath = deps.getPathForFile ?? defaultResolvePathForFile;
  const winTarget = deps.win ?? (typeof window !== 'undefined' ? (window as unknown as PreloadWindowTargetLike) : undefined);

  let nextThemeWatch = 0;
  const eventSubscribers = new Map<string, Set<EventListener>>();
  let hostEventHandler: ((event: IpcRendererEvent, envelope: HostEventEnvelope) => void) | null = null;

  const windowEventSubscribers = new Map<string, Set<(payload: unknown) => void>>();
  const windowEventHandlers = new Map<string, (event: IpcRendererEvent, payload: unknown) => void>();

  const fileDropSubscribers = new Map<(payload: PreloadFileDropPayload) => void, boolean>();
  let fileDropHandlers: {
    onDragEnter: (event: DragEvent) => void;
    onDragOver: (event: DragEvent) => void;
    onDragLeave: (event: DragEvent) => void;
    onDrop: (event: DragEvent) => void;
    onDragReset: () => void;
  } | null = null;

  let activeDragCleanup: (() => void) | null = null;
  let pagehideInstalled = false;

  const dispatchFileDrop = (payload: PreloadFileDropPayload, event?: DragEvent): void => {
    const withClientPosition = event && payload.type !== 'leave'
      ? { ...payload, clientPosition: { x: event.clientX, y: event.clientY } }
      : payload;
    for (const [subscriber, includeClientPosition] of [...fileDropSubscribers]) {
      try {
        subscriber(includeClientPosition ? withClientPosition : payload);
      } catch (error) {
        console.error('[FlintElectronPreload] File drop listener error:', error);
      }
    }
  };

  const teardownFileDropBridge = (): void => {
    if (!fileDropHandlers || !winTarget) return;
    winTarget.removeEventListener('dragenter', fileDropHandlers.onDragEnter as unknown as EventListenerOrEventListenerObject, true);
    winTarget.removeEventListener('dragover', fileDropHandlers.onDragOver as unknown as EventListenerOrEventListenerObject, true);
    winTarget.removeEventListener('dragleave', fileDropHandlers.onDragLeave as unknown as EventListenerOrEventListenerObject, true);
    winTarget.removeEventListener('drop', fileDropHandlers.onDrop as unknown as EventListenerOrEventListenerObject, true);
    winTarget.removeEventListener('dragend', fileDropHandlers.onDragReset as unknown as EventListenerOrEventListenerObject, true);
    winTarget.removeEventListener('blur', fileDropHandlers.onDragReset as unknown as EventListenerOrEventListenerObject, true);
    fileDropHandlers = null;
  };

  const ensureFileDropBridge = (): void => {
    if (fileDropHandlers || !winTarget) return;
    let dragDepth = 0;

    const onDragReset = (): void => {
      if (dragDepth === 0) return;
      dragDepth = 0;
      dispatchFileDrop({ type: 'leave' });
    };

    const onDragEnter = (event: DragEvent): void => {
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      dragDepth += 1;
      if (dragDepth === 1) {
        dispatchFileDrop({
          type: 'enter',
          paths: extractDroppedFilePaths(event.dataTransfer, resolvePath),
          position: toPhysicalDragPosition(event, winTarget),
        }, event);
      }
    };

    const onDragOver = (event: DragEvent): void => {
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
      dispatchFileDrop({
        type: 'over',
        position: toPhysicalDragPosition(event, winTarget),
      }, event);
    };

    const onDragLeave = (event: DragEvent): void => {
      if (!isExternalFileDrag(event) && dragDepth === 0) return;
      const exitedViewport =
        'relatedTarget' in event &&
        event.relatedTarget === null &&
        typeof event.clientX === 'number' &&
        typeof event.clientY === 'number' &&
        (event.clientX <= 0 ||
          event.clientY <= 0 ||
          (typeof winTarget.innerWidth === 'number' && event.clientX >= winTarget.innerWidth) ||
          (typeof winTarget.innerHeight === 'number' && event.clientY >= winTarget.innerHeight));
      dragDepth = exitedViewport ? 0 : Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        dispatchFileDrop({ type: 'leave' });
      }
    };

    const onDrop = (event: DragEvent): void => {
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      dragDepth = 0;
      dispatchFileDrop({
        type: 'drop',
        paths: extractDroppedFilePaths(event.dataTransfer, resolvePath),
        position: toPhysicalDragPosition(event, winTarget),
      }, event);
    };

    fileDropHandlers = { onDragEnter, onDragOver, onDragLeave, onDrop, onDragReset };
    winTarget.addEventListener('dragenter', onDragEnter as unknown as EventListenerOrEventListenerObject, true);
    winTarget.addEventListener('dragover', onDragOver as unknown as EventListenerOrEventListenerObject, true);
    winTarget.addEventListener('dragleave', onDragLeave as unknown as EventListenerOrEventListenerObject, true);
    winTarget.addEventListener('drop', onDrop as unknown as EventListenerOrEventListenerObject, true);
    winTarget.addEventListener('dragend', onDragReset as unknown as EventListenerOrEventListenerObject, true);
    winTarget.addEventListener('blur', onDragReset as unknown as EventListenerOrEventListenerObject, true);
  };

  const teardownHostEventBridge = (): void => {
    if (!hostEventHandler) return;
    ipc.removeListener(
      IPC_CHANNELS.TRANSPORT_EVENT,
      hostEventHandler as unknown as (event: IpcRendererEvent, ...args: unknown[]) => void,
    );
    hostEventHandler = null;
  };

  const ensureHostEventBridge = (): void => {
    if (hostEventHandler) return;
    hostEventHandler = (_event: IpcRendererEvent, envelope: HostEventEnvelope) => {
      const listeners = eventSubscribers.get(envelope.event);
      if (!listeners || listeners.size === 0) return;
      for (const listener of [...listeners]) {
        try {
          listener(envelope.payload);
        } catch (error) {
          console.error(`[FlintElectronPreload] Event listener error for '${envelope.event}':`, error);
        }
      }
    };
    ipc.on(
      IPC_CHANNELS.TRANSPORT_EVENT,
      hostEventHandler as unknown as (event: IpcRendererEvent, ...args: unknown[]) => void,
    );
  };

  const subscribeWindowEvent = <T>(channel: string, listener: (payload: T) => void): (() => void) => {
    let listeners = windowEventSubscribers.get(channel);
    if (!listeners) {
      listeners = new Set();
      windowEventSubscribers.set(channel, listeners);
    }

    if (!windowEventHandlers.has(channel)) {
      const sharedHandler = (_event: IpcRendererEvent, payload: unknown) => {
        const current = windowEventSubscribers.get(channel);
        if (!current || current.size === 0) return;
        for (const fn of [...current]) {
          try {
            fn(payload);
          } catch (error) {
            console.error(`[FlintElectronPreload] Window event listener error for '${channel}':`, error);
          }
        }
      };
      windowEventHandlers.set(channel, sharedHandler);
      ipc.on(
        channel,
        sharedHandler as unknown as (event: IpcRendererEvent, ...args: unknown[]) => void,
      );
    }

    const wrapped = listener as (payload: unknown) => void;
    listeners.add(wrapped);
    return () => {
      const current = windowEventSubscribers.get(channel);
      if (!current) return;
      current.delete(wrapped);
      if (current.size === 0) {
        windowEventSubscribers.delete(channel);
        const handler = windowEventHandlers.get(channel);
        if (handler) {
          ipc.removeListener(
            channel,
            handler as unknown as (event: IpcRendererEvent, ...args: unknown[]) => void,
          );
          windowEventHandlers.delete(channel);
        }
      }
    };
  };

  const cleanupAllBridges = (): void => {
    activeDragCleanup?.();
    activeDragCleanup = null;
    teardownFileDropBridge();
    fileDropSubscribers.clear();
    teardownHostEventBridge();
    eventSubscribers.clear();
    for (const [channel, handler] of windowEventHandlers.entries()) {
      ipc.removeListener(
        channel,
        handler as unknown as (event: IpcRendererEvent, ...args: unknown[]) => void,
      );
    }
    windowEventHandlers.clear();
    windowEventSubscribers.clear();
  };

  const ensurePagehideCleanup = (): void => {
    if (pagehideInstalled || !winTarget) return;
    pagehideInstalled = true;
    const onPagehide = (): void => {
      pagehideInstalled = false;
      cleanupAllBridges();
    };
    winTarget.addEventListener('pagehide', onPagehide, { once: true });
  };

  const startWindowDrag = async (channel: string, payload?: unknown): Promise<void> => {
    ensurePagehideCleanup();
    activeDragCleanup?.();
    activeDragCleanup = null;

    let startCompleted = false;
    let stoppedBeforeStartCompleted = false;

    const stop = (): void => {
      if (!activeDragCleanup && stoppedBeforeStartCompleted) return;
      activeDragCleanup?.();
      activeDragCleanup = null;
      if (!startCompleted) {
        stoppedBeforeStartCompleted = true;
        return;
      }
      void ipc.invoke(IPC_CHANNELS.WINDOW_STOP_DRAGGING).catch(() => {});
    };

    const onMoveCheckButtons = (event: Event): void => {
      const buttons = (event as MouseEvent).buttons;
      if (typeof buttons === 'number' && (buttons & 1) === 0) {
        stop();
      }
    };

    const onKeyDown = (event: Event): void => {
      if ((event as KeyboardEvent).key === 'Escape') {
        stop();
      }
    };

    if (winTarget) {
      winTarget.addEventListener('pointerup', stop, true);
      winTarget.addEventListener('mouseup', stop, true);
      winTarget.addEventListener('pointercancel', stop, true);
      winTarget.addEventListener('blur', stop, true);
      winTarget.addEventListener('contextmenu', stop, true);
      winTarget.addEventListener('keydown', onKeyDown, true);
      winTarget.addEventListener('pointermove', onMoveCheckButtons, true);
      winTarget.addEventListener('mousemove', onMoveCheckButtons, true);
      winTarget.addEventListener('pointerleave', onMoveCheckButtons, true);
      winTarget.addEventListener('mouseleave', onMoveCheckButtons, true);

      activeDragCleanup = () => {
        winTarget.removeEventListener('pointerup', stop, true);
        winTarget.removeEventListener('mouseup', stop, true);
        winTarget.removeEventListener('pointercancel', stop, true);
        winTarget.removeEventListener('blur', stop, true);
        winTarget.removeEventListener('contextmenu', stop, true);
        winTarget.removeEventListener('keydown', onKeyDown, true);
        winTarget.removeEventListener('pointermove', onMoveCheckButtons, true);
        winTarget.removeEventListener('mousemove', onMoveCheckButtons, true);
        winTarget.removeEventListener('pointerleave', onMoveCheckButtons, true);
        winTarget.removeEventListener('mouseleave', onMoveCheckButtons, true);
      };
    }

    try {
      await (payload !== undefined ? ipc.invoke(channel, payload) : ipc.invoke(channel));
    } catch (error) {
      activeDragCleanup?.();
      activeDragCleanup = null;
      throw error;
    }

    startCompleted = true;
    if (stoppedBeforeStartCompleted) {
      void ipc.invoke(IPC_CHANNELS.WINDOW_STOP_DRAGGING).catch(() => {});
    }
  };

  ensurePagehideCleanup();

  return {
    host: 'electron' as const,
    protocolVersion: 1,
    platform: deps.platform ?? process.platform,

    transport: {
      async invoke<T = unknown>(
        command: string,
        args?: Record<string, unknown> | Uint8Array,
      ): Promise<T> {
        const response = (await ipc.invoke(
          IPC_CHANNELS.TRANSPORT_INVOKE,
          command,
          args,
        )) as TransportInvokeResponse<T>;
        if (!response || typeof response !== 'object' || !('ok' in response)) {
          return response as unknown as T;
        }
        if (!response.ok) {
          throw reconstructInvokeError(response);
        }
        return response.value;
      },

      listen(event: string, listener: EventListener): () => void {
        ensurePagehideCleanup();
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
          if (eventSubscribers.size === 0) {
            teardownHostEventBridge();
          }
        };
      },

      emit(event: string, payload?: unknown): Promise<void> {
        return ipc.invoke(IPC_CHANNELS.TRANSPORT_EMIT, event, payload) as Promise<void>;
      },

      emitTo(target: string, event: string, payload?: unknown): Promise<void> {
        return ipc.invoke(IPC_CHANNELS.TRANSPORT_EMIT_TO, target, event, payload) as Promise<void>;
      },
    },

    dialog: {
      open(options?: Record<string, unknown>): Promise<string | string[] | null> {
        return ipc.invoke(IPC_CHANNELS.DIALOG_OPEN, options) as Promise<string | string[] | null>;
      },
      save(options?: Record<string, unknown>): Promise<string | null> {
        return ipc.invoke(IPC_CHANNELS.DIALOG_SAVE, options) as Promise<string | null>;
      },
      message(message: string, options?: Record<string, unknown>): Promise<void> {
        return ipc.invoke(IPC_CHANNELS.DIALOG_MESSAGE, message, options) as Promise<void>;
      },
    },

    path: {
      homeDir(): Promise<string> {
        return ipc.invoke(IPC_CHANNELS.PATH_HOME_DIR) as Promise<string>;
      },
      downloadDir(): Promise<string> {
        return ipc.invoke(IPC_CHANNELS.PATH_DOWNLOAD_DIR) as Promise<string>;
      },
      appDataDir(): Promise<string> {
        return ipc.invoke(IPC_CHANNELS.PATH_APP_DATA_DIR) as Promise<string>;
      },
      join(...paths: string[]): Promise<string> {
        return ipc.invoke(IPC_CHANNELS.PATH_JOIN, paths) as Promise<string>;
      },
    },

    opener: {
      openUrl(url: string): Promise<void> {
        return ipc.invoke(IPC_CHANNELS.OPENER_OPEN_URL, url) as Promise<void>;
      },
      openPath(targetPath: string): Promise<void> {
        return ipc.invoke(IPC_CHANNELS.OPENER_OPEN_PATH, targetPath) as Promise<void>;
      },
    },

    fs: {
      async watchThemes(listener: (kind: 'changed' | 'invalidated') => void): Promise<() => void> {
        const token = ++nextThemeWatch;
        let closed = false;
        const receive = (_event: IpcRendererEvent, source: unknown, kind: unknown): void => {
          if (closed || source !== token || (kind !== 'changed' && kind !== 'invalidated')) return;
          if (kind === 'invalidated') detach();
          listener(kind);
        };
        function detach(): void {
          closed = true;
          ipc.removeListener('flint:fs:theme-event', receive);
        }
        ipc.on('flint:fs:theme-event', receive);
        try {
          await ipc.invoke('flint:fs:watch-themes', token);
        } catch (error) {
          detach();
          throw error;
        }
        return () => {
          if (closed) return;
          detach();
          // Navigation/window destruction also releases the native handle.
          void ipc.invoke('flint:fs:unwatch-themes', token).catch(() => {});
        };
      },
      async readFile(targetPath: string): Promise<Uint8Array> {
        const buffer = (await ipc.invoke(IPC_CHANNELS.FS_READ_FILE, targetPath)) as
          | Buffer
          | Uint8Array;
        return buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
      },
      writeFile(targetPath: string, data: Uint8Array): Promise<void> {
        return ipc.invoke(IPC_CHANNELS.FS_WRITE_FILE, targetPath, data) as Promise<void>;
      },
      writeTextFile(targetPath: string, content: string): Promise<void> {
        return ipc.invoke(IPC_CHANNELS.FS_WRITE_TEXT_FILE, targetPath, content) as Promise<void>;
      },
      exists(targetPath: string): Promise<boolean> {
        return ipc.invoke(IPC_CHANNELS.FS_EXISTS, targetPath) as Promise<boolean>;
      },
      mkdir(targetPath: string, options?: { recursive?: boolean }): Promise<void> {
        return ipc.invoke(IPC_CHANNELS.FS_MKDIR, targetPath, options) as Promise<void>;
      },
      readDir(targetPath: string): Promise<
        Array<{
          name: string;
          isFile: boolean;
          isDirectory: boolean;
          isSymlink: boolean;
          size?: number;
          mtimeMs?: number;
        }>
      > {
        return ipc.invoke(IPC_CHANNELS.FS_READ_DIR, targetPath) as Promise<
          Array<{
            name: string;
            isFile: boolean;
            isDirectory: boolean;
            isSymlink: boolean;
            size?: number;
            mtimeMs?: number;
          }>
        >;
      },
    },

    clipboard: {
      readText(): Promise<string> {
        return ipc.invoke(IPC_CHANNELS.CLIPBOARD_READ_TEXT) as Promise<string>;
      },
      writeText(text: string): Promise<void> {
        return ipc.invoke(IPC_CHANNELS.CLIPBOARD_WRITE_TEXT, text) as Promise<void>;
      },
      paste(): Promise<boolean> {
        return ipc.invoke(IPC_CHANNELS.CLIPBOARD_PASTE) as Promise<boolean>;
      },
    },

    window: {
      label: resolveCurrentWindowLabel(deps.argv),
      supportsNativeControls: true,
      show: (): Promise<void> => ipc.invoke(IPC_CHANNELS.WINDOW_SHOW) as Promise<void>,
      setFocus: (): Promise<void> => ipc.invoke(IPC_CHANNELS.WINDOW_SET_FOCUS) as Promise<void>,
      minimize: (): Promise<void> => ipc.invoke(IPC_CHANNELS.WINDOW_MINIMIZE) as Promise<void>,
      maximize: (): Promise<void> => ipc.invoke(IPC_CHANNELS.WINDOW_MAXIMIZE) as Promise<void>,
      unmaximize: (): Promise<void> => ipc.invoke(IPC_CHANNELS.WINDOW_UNMAXIMIZE) as Promise<void>,
      toggleMaximize: (): Promise<void> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_TOGGLE_MAXIMIZE) as Promise<void>,
      close: (): Promise<void> => ipc.invoke(IPC_CHANNELS.WINDOW_CLOSE) as Promise<void>,
      isVisible: (): Promise<boolean> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_IS_VISIBLE) as Promise<boolean>,
      isMinimized: (): Promise<boolean> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_IS_MINIMIZED) as Promise<boolean>,
      isMaximized: (): Promise<boolean> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_IS_MAXIMIZED) as Promise<boolean>,
      isFullscreen: (): Promise<boolean> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_IS_FULLSCREEN) as Promise<boolean>,
      scaleFactor: (): Promise<number> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_SCALE_FACTOR) as Promise<number>,
      startDragging: (): Promise<void> => startWindowDrag(IPC_CHANNELS.WINDOW_START_DRAGGING),
      startResizeDragging: (direction: WindowResizeDirection): Promise<void> =>
        startWindowDrag(IPC_CHANNELS.WINDOW_START_RESIZE_DRAGGING, direction),
      setZoom: (factor: number): Promise<void> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_SET_ZOOM, factor) as Promise<void>,
      getGeometry: (): Promise<WindowGeometryPayload> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_GET_GEOMETRY) as Promise<WindowGeometryPayload>,
      getCurrentMonitorWorkArea: (): Promise<MonitorWorkAreaPayload | null> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_GET_MONITOR_WORK_AREA) as Promise<MonitorWorkAreaPayload | null>,
      setBounds: (bounds: WindowBoundsPayload): Promise<void> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_SET_BOUNDS, bounds) as Promise<void>,
      setSize: (size: WindowSizePayload): Promise<void> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_SET_SIZE, size) as Promise<void>,
      setPosition: (position: WindowPositionPayload): Promise<void> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_SET_POSITION, position) as Promise<void>,
      setMinSize: (size: WindowSizePayload | null): Promise<void> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_SET_MIN_SIZE, size) as Promise<void>,
      setResizable: (resizable: boolean): Promise<void> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_SET_RESIZABLE, resizable) as Promise<void>,
      setDecorations: (decorations: boolean): Promise<void> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_SET_DECORATIONS, decorations) as Promise<void>,
      setSkipTaskbar: (skip: boolean): Promise<void> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_SET_SKIP_TASKBAR, skip) as Promise<void>,
      setAlwaysOnTop: (alwaysOnTop: boolean): Promise<void> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_SET_ALWAYS_ON_TOP, alwaysOnTop) as Promise<void>,
      setTitleBarStyle: (style: WindowTitleBarStyle): Promise<void> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_SET_TITLE_BAR_STYLE, style) as Promise<void>,
      center: (): Promise<void> => ipc.invoke(IPC_CHANNELS.WINDOW_CENTER) as Promise<void>,
      openAuxiliaryWindow: (options: OpenAuxiliaryWindowPayload): Promise<WindowSummaryPayload> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_OPEN_AUXILIARY, options) as Promise<WindowSummaryPayload>,
      closeWindowByLabel: (label: string): Promise<boolean> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_CLOSE_BY_LABEL, label) as Promise<boolean>,
      focusWindowByLabel: (label: string): Promise<boolean> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_FOCUS_BY_LABEL, label) as Promise<boolean>,
      listOpenWindows: (): Promise<WindowSummaryPayload[]> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_LIST_OPEN) as Promise<WindowSummaryPayload[]>,
      snapWindowToCorner: (label: string, corner: WindowCorner): Promise<boolean> =>
        ipc.invoke(IPC_CHANNELS.WINDOW_SNAP_CORNER, label, corner) as Promise<boolean>,
      getPathForFile: (file: File): string => resolvePath(file),
      onResized: (listener: () => void): (() => void) => {
        ensurePagehideCleanup();
        return subscribeWindowEvent<void>(IPC_CHANNELS.WINDOW_EVENT_RESIZED, () => listener());
      },
      onFocusChanged: (listener: (focused: boolean) => void): (() => void) => {
        ensurePagehideCleanup();
        return subscribeWindowEvent<boolean>(IPC_CHANNELS.WINDOW_EVENT_FOCUS, focused =>
          listener(focused),
        );
      },
      onDragDropEvent: (
        listener: (payload: PreloadFileDropPayload) => void,
        { includeClientPosition = false } = {},
      ): (() => void) => {
        ensurePagehideCleanup();
        fileDropSubscribers.set(listener, includeClientPosition);
        if (fileDropSubscribers.size === 1) {
          ensureFileDropBridge();
        }
        return () => {
          fileDropSubscribers.delete(listener);
          if (fileDropSubscribers.size === 0) {
            teardownFileDropBridge();
          }
        };
      },
    },

    log: {
      trace: (message: string) => ipc.send(IPC_CHANNELS.LOG_FORWARD, 'trace', message),
      debug: (message: string) => ipc.send(IPC_CHANNELS.LOG_FORWARD, 'debug', message),
      info: (message: string) => ipc.send(IPC_CHANNELS.LOG_FORWARD, 'info', message),
      warn: (message: string) => ipc.send(IPC_CHANNELS.LOG_FORWARD, 'warn', message),
      error: (message: string) => ipc.send(IPC_CHANNELS.LOG_FORWARD, 'error', message),
    },

    diagnostics: {
      appendEvents: (events: unknown[]) => {
        if (!Array.isArray(events) || events.length === 0) return;
        ipc.send(IPC_CHANNELS.DIAGNOSTICS_APPEND_EVENTS, events);
      },
    },
  };
}

function applyBootstrapDomAttributes(bootstrap: StartupBootstrapPayload): void {
  if (typeof document === 'undefined') return;
  const apply = (): void => {
    const root = document.documentElement;
    if (!root) return;
    const { appearance, nativeSidebarMaterial } = bootstrap;
    const mode = appearance.isLight ? 'light' : 'dark';
    root.setAttribute('data-openbitfun-appearance', appearance.id);
    root.setAttribute('data-openbitfun-appearance-mode', mode);
    root.setAttribute('data-openbitfun-design-system-root', '');
    root.setAttribute('data-color-scheme', mode);
    root.setAttribute('data-contrast', 'standard');
    root.setAttribute('data-density', 'compact');
    if (nativeSidebarMaterial) {
      root.setAttribute('data-openbitfun-native-material', 'sidebar');
    } else {
      root.removeAttribute('data-openbitfun-native-material');
    }
    root.style.setProperty('--openbitfun-color-surface-canvas', appearance.bgPrimary);
    root.style.setProperty('--openbitfun-color-surface-panel', appearance.bgSecondary);
    root.style.setProperty('--openbitfun-color-surface-tertiary', appearance.bgPrimary);
    root.style.setProperty('--openbitfun-color-surface-workbench', appearance.bgPrimary);
    root.style.setProperty('--openbitfun-color-surface-scene', appearance.bgScene);
    root.style.setProperty('--openbitfun-color-surface-chrome', appearance.bgPrimary);
    root.style.setProperty('--openbitfun-color-content-primary', appearance.textPrimary);
    root.style.setProperty('--openbitfun-color-content-muted', appearance.textMuted);
    root.style.setProperty('--openbitfun-color-accent-default', appearance.accentColor);
    const pageBg = nativeSidebarMaterial ? 'transparent' : appearance.bgPrimary;
    root.style.backgroundColor = pageBg;
    if (document.body) {
      document.body.style.backgroundColor = pageBg;
    }
  };
  if (document.documentElement) {
    apply();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', apply, { once: true });
  }
}

/** Second line of defense: never expose the bridge in a child or a different document. */
export function desktopPreloadRole(argv: readonly string[], mainFrame: boolean, href: string) {
  if (!mainFrame) return null;
  const argument = (prefix: string) => argv.find(arg => arg.startsWith(prefix))?.slice(prefix.length);
  const role = argument('--flint-window-role=');
  if (role !== 'main' && role !== 'desktop-card') return null;
  try {
    const url = new URL(href);
    if (url.username || url.password) return null;
    url.search = url.hash = '';
    let site: string;
    if (url.protocol === 'file:') site = url.href;
    else if (url.protocol === 'flint:' && url.host === 'app') site = 'flint://app';
    else if (url.protocol === 'http:' || url.protocol === 'https:') site = url.origin;
    else return null;
    return site === argument('--flint-bridge-site=') ? role : null;
  } catch {
    return null;
  }
}

const role = typeof process !== 'undefined' && process.versions?.electron && typeof location !== 'undefined'
  ? desktopPreloadRole(process.argv, process.isMainFrame, location.href)
  : null;

if (role && contextBridge && typeof contextBridge.exposeInMainWorld === 'function') {
  const desktopHostBridge = createDesktopHostBridge({
    ipc: ipcRenderer as unknown as PreloadIpcLike,
  });
  const { host, platform, protocolVersion, transport, opener, log, diagnostics, window: controls } = desktopHostBridge;
  contextBridge.exposeInMainWorld('__FLINT_DESKTOP_HOST__', role === 'main' ? desktopHostBridge : {
    host, platform, protocolVersion, log, diagnostics,
    transport: { invoke: transport.invoke, listen: transport.listen, emit: transport.emit },
    opener: { openUrl: opener.openUrl },
    window: {
      label: controls.label, supportsNativeControls: true,
      startDragging: controls.startDragging, startResizeDragging: controls.startResizeDragging,
    },
  });
  contextBridge.exposeInMainWorld('flintDiagnostics', {
    appendEvents: diagnostics.appendEvents,
  });
  const bootstrap = decodeBootstrapArg(process.argv);
  if (bootstrap) {
    contextBridge.exposeInMainWorld('__OPENBITFUN_BOOTSTRAP_APPEARANCE_ID__', bootstrap.appearance.id);
    contextBridge.exposeInMainWorld(
      '__OPENBITFUN_BOOTSTRAP_APPEARANCE_SELECTION__',
      bootstrap.appearanceSelection,
    );
    contextBridge.exposeInMainWorld('__OPENBITFUN_BOOTSTRAP_LOCALE__', bootstrap.locale);
    contextBridge.exposeInMainWorld(
      '__OPENBITFUN_SHOW_STARTUP_WINDOW_CONTROLS__',
      bootstrap.showStartupWindowControls,
    );
    contextBridge.exposeInMainWorld('__OPENBITFUN_BOOTSTRAP_APPEARANCE__', {
      ...bootstrap.appearance,
      nativeSidebarMaterial: bootstrap.nativeSidebarMaterial,
    });
    applyBootstrapDomAttributes(bootstrap);
  } else {
    contextBridge.exposeInMainWorld(
      '__OPENBITFUN_SHOW_STARTUP_WINDOW_CONTROLS__',
      process.platform !== 'darwin',
    );
  }
}
