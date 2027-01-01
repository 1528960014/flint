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

interface FileDropCoordinates {
  /** Physical pixels, also understood by older renderers. */
  position: { x: number; y: number };
  /** Original DOM client coordinates when supplied by Electron. */
  clientPosition?: { x: number; y: number };
}

export type DesktopFileDropPayload =
  | ({ type: 'enter'; paths: string[] } & FileDropCoordinates)
  | ({ type: 'over' } & FileDropCoordinates)
  | ({ type: 'drop'; paths: string[] } & FileDropCoordinates)
  | { type: 'leave' };

export type DesktopCoordinateUnit = 'physical' | 'logical';

export interface DesktopWindowSizeInput {
  width: number;
  height: number;
  unit?: DesktopCoordinateUnit;
}

export interface DesktopWindowPositionInput {
  x: number;
  y: number;
  unit?: DesktopCoordinateUnit;
}

export interface DesktopWindowBoundsInput {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  unit?: DesktopCoordinateUnit;
}

export interface DesktopWindowGeometry {
  /** Outer window position in physical pixels. */
  x: number;
  y: number;
  /** Inner (client/content) size in physical pixels. */
  innerWidth: number;
  innerHeight: number;
  /** Outer (frame-included) size in physical pixels. */
  outerWidth: number;
  outerHeight: number;
  scaleFactor: number;
  isMaximized: boolean;
  isDecorated?: boolean;
}

export interface DesktopPhysicalArea {
  position: {
    x: number;
    y: number;
  };
  size: {
    width: number;
    height: number;
  };
}

export interface DesktopMonitorWorkArea {
  position: {
    x: number;
    y: number;
  };
  size: {
    width: number;
    height: number;
  };
  workArea?: DesktopPhysicalArea;
  scaleFactor: number;
}

export type DesktopWindowTitleBarStyle = 'visible' | 'transparent' | 'overlay';

export type DesktopAuxiliaryWindowKind = 'desktop-card' | 'spark-pip' | 'auxiliary';

export type DesktopWindowCorner =
  | 'tl'
  | 'tr'
  | 'bl'
  | 'br'
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right';

export interface DesktopOpenWindowOptions {
  label: string;
  kind?: DesktopAuxiliaryWindowKind;
  title?: string;
  url?: string;
  query?: string;
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  x?: number;
  y?: number;
  corner?: DesktopWindowCorner;
  alwaysOnTop?: boolean;
  skipTaskbar?: boolean;
  resizable?: boolean;
  frame?: boolean;
  transparent?: boolean;
  focus?: boolean;
}

export interface DesktopWindowSummary {
  label: string;
  kind: 'main' | DesktopAuxiliaryWindowKind;
  title: string;
  visible: boolean;
  focused: boolean;
  alwaysOnTop: boolean;
}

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
  getGeometry?(): Promise<DesktopWindowGeometry>;
  getCurrentMonitorWorkArea?(): Promise<DesktopMonitorWorkArea | null>;
  setBounds?(bounds: DesktopWindowBoundsInput): Promise<void>;
  setSize?(size: DesktopWindowSizeInput): Promise<void>;
  setPosition?(position: DesktopWindowPositionInput): Promise<void>;
  setMinSize?(size: DesktopWindowSizeInput | null): Promise<void>;
  setResizable?(resizable: boolean): Promise<void>;
  setDecorations?(decorations: boolean): Promise<void>;
  setSkipTaskbar?(skip: boolean): Promise<void>;
  setAlwaysOnTop?(alwaysOnTop: boolean): Promise<void>;
  setTitleBarStyle?(style: DesktopWindowTitleBarStyle): Promise<void>;
  center?(): Promise<void>;
  openAuxiliaryWindow?(options: DesktopOpenWindowOptions): Promise<DesktopWindowSummary>;
  closeWindowByLabel?(label: string): Promise<boolean>;
  focusWindowByLabel?(label: string): Promise<boolean>;
  listOpenWindows?(): Promise<DesktopWindowSummary[]>;
  snapWindowToCorner?(label: string, corner: DesktopWindowCorner): Promise<boolean>;
  getPathForFile?(file: File): string;
  onResized?(listener: () => void): DesktopHostUnlisten | Promise<DesktopHostUnlisten>;
  onFocusChanged?(listener: (focused: boolean) => void): DesktopHostUnlisten | Promise<DesktopHostUnlisten>;
  onDragDropEvent?(
    listener: (payload: DesktopFileDropPayload) => void,
    options?: { includeClientPosition?: boolean },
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
  paste?(): Promise<boolean>;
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
