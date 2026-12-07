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

  // Renderer -> Main structured log forwarding
  LOG_FORWARD: 'flint:log:forward',
} as const;

/** Matches Rust `crate::host_events::HostEventEnvelope`. */
export interface HostEventEnvelope {
  event: string;
  payload: unknown;
}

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
