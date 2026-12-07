/**
 * Host-agnostic desktop bridge contract shared between Electron preload
 * (`window.__FLINT_DESKTOP_HOST__`) and the Tauri fallback adapters in
 * `@/infrastructure/desktop-host`.
 *
 * Keeping all desktop capabilities behind this surface allows the web UI to
 * run identically on Tauri today and on Electron + Rust Daemon tomorrow with
 * zero `@tauri-apps/*` imports outside the adapter layer.
 */

export type FlintDesktopHostKind = 'electron' | 'tauri' | 'web';

export type DesktopHostUnlisten = () => void;

export interface DesktopDialogFilter {
  name: string;
  extensions: string[];
}

export interface DesktopOpenDialogOptions {
  title?: string;
  defaultPath?: string;
  directory?: boolean;
  multiple?: boolean;
  recursive?: boolean;
  canCreateDirectories?: boolean;
  filters?: DesktopDialogFilter[];
}

export interface DesktopSaveDialogOptions {
  title?: string;
  defaultPath?: string;
  canCreateDirectories?: boolean;
  filters?: DesktopDialogFilter[];
}

export interface DesktopMessageDialogOptions {
  title?: string;
  kind?: 'info' | 'warning' | 'error';
  okLabel?: string;
}

export interface DesktopHostTransport {
  invoke<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T>;
  listen(event: string, listener: (payload: unknown) => void): DesktopHostUnlisten | Promise<DesktopHostUnlisten>;
  emit?(event: string, payload?: unknown): Promise<void>;
  emitTo?(target: string, event: string, payload?: unknown): Promise<void>;
}

export interface DesktopHostDialog {
  open(options?: DesktopOpenDialogOptions): Promise<string | string[] | null>;
  save(options?: DesktopSaveDialogOptions): Promise<string | null>;
  message?(message: string, options?: DesktopMessageDialogOptions): Promise<void>;
}

export interface DesktopHostPath {
  homeDir(): Promise<string>;
  downloadDir(): Promise<string>;
  appDataDir?(): Promise<string>;
  join(...paths: string[]): Promise<string>;
}

export interface DesktopHostOpener {
  openUrl(url: string): Promise<void>;
  openPath?(path: string): Promise<void>;
}

export type DesktopWindowResizeDirection =
  | 'North'
  | 'South'
  | 'East'
  | 'West'
  | 'NorthEast'
  | 'NorthWest'
  | 'SouthEast'
  | 'SouthWest';

export type DesktopFileDropPayload =
  | { type: 'enter'; paths: string[]; position: { x: number; y: number } }
  | { type: 'over'; position: { x: number; y: number } }
  | { type: 'drop'; paths: string[]; position: { x: number; y: number } }
  | { type: 'leave' };

export interface DesktopHostWindow {
  readonly label?: string;
  readonly supportsNativeControls?: boolean;
  show?(): Promise<void>;
  setFocus?(): Promise<void>;
  minimize?(): Promise<void>;
  maximize?(): Promise<void>;
  unmaximize?(): Promise<void>;
  toggleMaximize?(): Promise<void>;
  close?(): Promise<void>;
  isVisible?(): Promise<boolean>;
  isMinimized?(): Promise<boolean>;
  isMaximized?(): Promise<boolean>;
  isFullscreen?(): Promise<boolean>;
  scaleFactor?(): Promise<number>;
  startDragging?(): Promise<void>;
  startResizeDragging?(direction: DesktopWindowResizeDirection): Promise<void>;
  setZoom?(factor: number): Promise<void>;
  onResized?(listener: () => void): DesktopHostUnlisten | Promise<DesktopHostUnlisten>;
  onFocusChanged?(listener: (focused: boolean) => void): DesktopHostUnlisten | Promise<DesktopHostUnlisten>;
  onDragDropEvent?(
    listener: (payload: DesktopFileDropPayload) => void,
  ): DesktopHostUnlisten | Promise<DesktopHostUnlisten>;
}

export interface DesktopFsDirEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
  size?: number;
  mtimeMs?: number;
}

export interface DesktopHostFs {
  readFile?(path: string): Promise<Uint8Array>;
  writeFile?(path: string, data: Uint8Array): Promise<void>;
  writeTextFile?(path: string, content: string): Promise<void>;
  exists?(path: string): Promise<boolean>;
  mkdir?(path: string, options?: { recursive?: boolean }): Promise<void>;
  readDir?(path: string): Promise<DesktopFsDirEntry[]>;
}

export interface DesktopHostClipboard {
  readText?(): Promise<string>;
  writeText?(text: string): Promise<void>;
}

export interface DesktopHostLog {
  trace?(message: string): void;
  debug?(message: string): void;
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

export interface FlintDesktopHostBridge {
  readonly host: 'electron';
  readonly protocolVersion?: number;
  readonly platform?: NodeJS.Platform | string;
  readonly transport: DesktopHostTransport;
  readonly dialog?: DesktopHostDialog;
  readonly path?: DesktopHostPath;
  readonly opener?: DesktopHostOpener;
  readonly window?: DesktopHostWindow;
  readonly fs?: DesktopHostFs;
  readonly clipboard?: DesktopHostClipboard;
  readonly log?: DesktopHostLog;
}

declare global {
  interface Window {
    __FLINT_DESKTOP_HOST__?: FlintDesktopHostBridge;
  }
}
