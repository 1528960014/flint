/**
 * Shared IPC channel table (Main <-> Preload) and JSON-RPC 2.0 wire types
 * (Electron Main <-> Rust `flint-daemon` sidecar).
 */

export const IPC_CHANNELS = {
  // Transport (daemon commands + host event bus)
  TRANSPORT_INVOKE: 'flint:transport:invoke',
  TRANSPORT_EMIT: 'flint:transport:emit',
  TRANSPORT_EMIT_TO: 'flint:transport:emit-to',
  TRANSPORT_EVENT: 'flint:transport:event',

  // Dialogs
  DIALOG_OPEN: 'flint:dialog:open',
  DIALOG_SAVE: 'flint:dialog:save',
  DIALOG_MESSAGE: 'flint:dialog:message',

  // Paths
  PATH_HOME_DIR: 'flint:path:home-dir',
  PATH_DOWNLOAD_DIR: 'flint:path:download-dir',
  PATH_APP_DATA_DIR: 'flint:path:app-data-dir',
  PATH_JOIN: 'flint:path:join',

  // Opener
  OPENER_OPEN_URL: 'flint:opener:open-url',
  OPENER_OPEN_PATH: 'flint:opener:open-path',

  // Local FS
  FS_READ_FILE: 'flint:fs:read-file',
  FS_WRITE_FILE: 'flint:fs:write-file',
  FS_WRITE_TEXT_FILE: 'flint:fs:write-text-file',
  FS_EXISTS: 'flint:fs:exists',
  FS_MKDIR: 'flint:fs:mkdir',
  FS_READ_DIR: 'flint:fs:read-dir',

  // Clipboard
  CLIPBOARD_READ_TEXT: 'flint:clipboard:read-text',
  CLIPBOARD_WRITE_TEXT: 'flint:clipboard:write-text',
  CLIPBOARD_PASTE: 'flint:clipboard:paste',

  // Window controls & lifecycle
  WINDOW_SHOW: 'flint:window:show',
  WINDOW_SET_FOCUS: 'flint:window:set-focus',
  WINDOW_MINIMIZE: 'flint:window:minimize',
  WINDOW_MAXIMIZE: 'flint:window:maximize',
  WINDOW_UNMAXIMIZE: 'flint:window:unmaximize',
  WINDOW_TOGGLE_MAXIMIZE: 'flint:window:toggle-maximize',
  WINDOW_CLOSE: 'flint:window:close',
  WINDOW_IS_VISIBLE: 'flint:window:is-visible',
  WINDOW_IS_MINIMIZED: 'flint:window:is-minimized',
  WINDOW_IS_MAXIMIZED: 'flint:window:is-maximized',
  WINDOW_IS_FULLSCREEN: 'flint:window:is-fullscreen',
  WINDOW_SCALE_FACTOR: 'flint:window:scale-factor',
  WINDOW_SET_ZOOM: 'flint:window:set-zoom',
  WINDOW_EVENT_RESIZED: 'flint:window:event:resized',
  WINDOW_EVENT_FOCUS: 'flint:window:event:focus',

  // Window geometry & chrome controls
  WINDOW_GET_GEOMETRY: 'flint:window:get-geometry',
  WINDOW_GET_MONITOR_WORK_AREA: 'flint:window:get-monitor-work-area',
  WINDOW_SET_BOUNDS: 'flint:window:set-bounds',
  WINDOW_SET_SIZE: 'flint:window:set-size',
  WINDOW_SET_POSITION: 'flint:window:set-position',
  WINDOW_SET_MIN_SIZE: 'flint:window:set-min-size',
  WINDOW_SET_RESIZABLE: 'flint:window:set-resizable',
  WINDOW_SET_DECORATIONS: 'flint:window:set-decorations',
  WINDOW_SET_SKIP_TASKBAR: 'flint:window:set-skip-taskbar',
  WINDOW_SET_ALWAYS_ON_TOP: 'flint:window:set-always-on-top',
  WINDOW_SET_TITLE_BAR_STYLE: 'flint:window:set-title-bar-style',
  WINDOW_CENTER: 'flint:window:center',
  WINDOW_START_DRAGGING: 'flint:window:start-dragging',
  WINDOW_START_RESIZE_DRAGGING: 'flint:window:start-resize-dragging',
  WINDOW_STOP_DRAGGING: 'flint:window:stop-dragging',

  // Multi-window registry (main, desktop-card, spark-pip, auxiliary)
  WINDOW_OPEN_AUXILIARY: 'flint:window:open-auxiliary',
  WINDOW_CLOSE_BY_LABEL: 'flint:window:close-by-label',
  WINDOW_FOCUS_BY_LABEL: 'flint:window:focus-by-label',
  WINDOW_LIST_OPEN: 'flint:window:list-open',
  WINDOW_SNAP_CORNER: 'flint:window:snap-corner',

  // Renderer -> Main structured log forwarding
  LOG_FORWARD: 'flint:log:forward',
  // Renderer -> Main batched UI freeze / click-dead / memory diagnostics JSONL append
  DIAGNOSTICS_APPEND_EVENTS: 'flint:diagnostics:append-events',
} as const;

export type WindowCoordinateUnit = 'physical' | 'logical';

export interface WindowSizePayload {
  width: number;
  height: number;
  unit?: WindowCoordinateUnit;
}

export interface WindowPositionPayload {
  x: number;
  y: number;
  unit?: WindowCoordinateUnit;
}

export interface WindowBoundsPayload {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  unit?: WindowCoordinateUnit;
}

export interface WindowGeometryPayload {
  x: number;
  y: number;
  innerWidth: number;
  innerHeight: number;
  outerWidth: number;
  outerHeight: number;
  scaleFactor: number;
  isMaximized: boolean;
  isDecorated?: boolean;
}

export interface MonitorWorkAreaPayload {
  position: {
    x: number;
    y: number;
  };
  size: {
    width: number;
    height: number;
  };
  workArea: {
    position: {
      x: number;
      y: number;
    };
    size: {
      width: number;
      height: number;
    };
  };
  scaleFactor: number;
}

export type WindowTitleBarStyle = 'visible' | 'transparent' | 'overlay';

export type WindowResizeDirection =
  | 'North'
  | 'South'
  | 'East'
  | 'West'
  | 'NorthEast'
  | 'NorthWest'
  | 'SouthEast'
  | 'SouthWest';

export type AuxiliaryWindowKind = 'desktop-card' | 'spark-pip' | 'auxiliary';

export type WindowCorner =
  | 'tl'
  | 'tr'
  | 'bl'
  | 'br'
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right'
  | 'top_left'
  | 'top_right'
  | 'bottom_left'
  | 'bottom_right';

export interface OpenAuxiliaryWindowPayload {
  label: string;
  kind?: AuxiliaryWindowKind;
  title?: string;
  url?: string;
  query?: string;
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  x?: number;
  y?: number;
  corner?: WindowCorner;
  alwaysOnTop?: boolean;
  skipTaskbar?: boolean;
  resizable?: boolean;
  frame?: boolean;
  transparent?: boolean;
  focus?: boolean;
}

export interface WindowSummaryPayload {
  label: string;
  kind: 'main' | AuxiliaryWindowKind;
  title: string;
  visible: boolean;
  focused: boolean;
  alwaysOnTop: boolean;
}

/** Matches Rust `crate::host_events::HostEventEnvelope`. */
export interface HostEventEnvelope {
  event: string;
  payload: unknown;
}

/**
 * Envelope returned across `IPC_CHANNELS.TRANSPORT_INVOKE` (Main -> Preload)
 * so expected rejections propagate cleanly to the renderer without Electron's
 * default `ipcMain.handle` stack-trace noise.
 */
export type TransportInvokeResponse<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; error: string; code?: number | string; data?: unknown };

export interface DaemonRequestFrame {
  jsonrpc: '2.0';
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface DaemonErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface DaemonResponseFrame {
  jsonrpc: '2.0';
  id: string;
  result?: unknown;
  error?: DaemonErrorObject;
}

export interface DaemonNotificationFrame {
  jsonrpc: '2.0';
  method: 'host/event';
  params: HostEventEnvelope;
}

export type DaemonIncomingFrame = DaemonResponseFrame | DaemonNotificationFrame;

export function isDaemonNotificationFrame(
  frame: unknown,
): frame is DaemonNotificationFrame {
  if (!frame || typeof frame !== 'object') return false;
  const record = frame as Record<string, unknown>;
  return (
    record.jsonrpc === '2.0' &&
    record.method === 'host/event' &&
    record.params !== null &&
    typeof record.params === 'object' &&
    typeof (record.params as Record<string, unknown>).event === 'string'
  );
}

export function isDaemonResponseFrame(
  frame: unknown,
): frame is DaemonResponseFrame {
  if (!frame || typeof frame !== 'object') return false;
  const record = frame as Record<string, unknown>;
  return record.jsonrpc === '2.0' && typeof record.id === 'string';
}

export const BOOTSTRAP_ARG_PREFIX = '--flint-bootstrap=';

export interface StartupAppearanceEntry {
  id: string;
  bgPrimary: string;
  bgSecondary: string;
  bgScene: string;
  isLight: boolean;
  textPrimary: string;
  textMuted: string;
  accentColor: string;
}

export interface StartupBootstrapPayload {
  appearance: StartupAppearanceEntry;
  appearanceSelection: string | null;
  locale: string;
  showStartupWindowControls: boolean;
  nativeSidebarMaterial: boolean;
}

/**
 * Decodes `--flint-bootstrap=<base64-utf8-json>` without relying on Node-only
 * modules so sandboxed Electron preload scripts can safely call it.
 */
export function decodeBootstrapArg(argv: readonly string[]): StartupBootstrapPayload | null {
  try {
    const match = argv.find(
      arg => typeof arg === 'string' && arg.startsWith(BOOTSTRAP_ARG_PREFIX),
    );
    if (!match) return null;
    const base64 = match.slice(BOOTSTRAP_ARG_PREFIX.length);
    let raw: string;
    if (typeof atob === 'function') {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      raw = new TextDecoder('utf-8').decode(bytes);
    } else {
      raw = Buffer.from(base64, 'base64').toString('utf8');
    }
    const parsed = JSON.parse(raw) as Partial<StartupBootstrapPayload> | null;
    if (!parsed || typeof parsed !== 'object' || !parsed.appearance) {
      return null;
    }
    return parsed as StartupBootstrapPayload;
  } catch {
    return null;
  }
}
