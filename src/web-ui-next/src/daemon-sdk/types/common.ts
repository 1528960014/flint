export type DaemonConnectionState =
  | 'stopped'
  | 'starting'
  | 'ready'
  | 'disconnected'
  | 'recovering';

export interface DaemonStatusEventPayload {
  state: DaemonConnectionState;
  detail: string | null;
  attempt: number;
  quitting?: boolean;
}

export interface DaemonReadyEventPayload {
  protocolVersion: number;
  pid: number;
  commands?: string[];
  maxRequestBytes?: number;
}

export interface EventStreamLaggedPayload {
  dropped?: number;
  droppedCount?: number;
  limitBytes?: number;
  inFlightRequests?: number;
  reason?: string;
  sessionId?: string;
}

export type RpcTimeoutTier = 'fast' | 'standard' | 'heavy' | 'long';

export const RPC_TIMEOUT_MS: Readonly<Record<RpcTimeoutTier, number>> = {
  fast: 5_000,
  standard: 15_000,
  heavy: 60_000,
  long: 120_000,
};

export interface RpcCallOptions {
  timeoutTier?: RpcTimeoutTier;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** True for idempotent reads eligible for bounded wait queue during starting/recovering. */
  idempotent?: boolean;
  quiet?: boolean;
  /** Electron main handles this command without consulting the sidecar. */
  hostLocal?: boolean;
}

export type DaemonErrorKind =
  | 'RPC_ERROR'
  | 'METHOD_NOT_FOUND'
  | 'TIMEOUT'
  | 'DISCONNECTED'
  | 'ABORTED'
  | 'OVERSIZED_FRAME'
  | 'VALIDATION_ERROR';

export interface DaemonSdkErrorInit {
  kind: DaemonErrorKind;
  command: string;
  message: string;
  code?: number | string;
  data?: unknown;
  quiet?: boolean;
  cause?: unknown;
}

export class DaemonSdkError extends Error {
  readonly kind: DaemonErrorKind;
  readonly command: string;
  readonly code?: number | string;
  readonly data?: unknown;
  readonly quiet: boolean;

  constructor(init: DaemonSdkErrorInit) {
    super(init.message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'DaemonSdkError';
    this.kind = init.kind;
    this.command = init.command;
    this.code = init.code;
    this.data = init.data;
    this.quiet = Boolean(init.quiet);
  }
}

export type HostFileDropPayload =
  | { type: 'enter'; paths: string[]; position: { x: number; y: number } }
  | { type: 'over'; position: { x: number; y: number } }
  | { type: 'drop'; paths: string[]; position: { x: number; y: number } }
  | { type: 'leave' };

export interface HostDirEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
  size?: number;
  mtimeMs?: number;
}

export interface HostWindowGeometry {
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

export interface HostWindowSummary {
  label: string;
  kind: 'main' | 'desktop-card' | 'spark-pip' | 'auxiliary';
  title: string;
  visible: boolean;
  focused: boolean;
  alwaysOnTop: boolean;
}

export type HostWindowCorner =
  | 'tl'
  | 'tr'
  | 'bl'
  | 'br'
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right';

export interface DesktopHostBridge {
  readonly host: 'electron';
  readonly protocolVersion: number;
  readonly platform: string;
  readonly transport: {
    invoke<T = unknown>(
      command: string,
      args?: Record<string, unknown> | Uint8Array,
    ): Promise<T>;
    listen(event: string, listener: (payload: unknown) => void): () => void;
    emit(event: string, payload?: unknown): Promise<void>;
    emitTo(target: string, event: string, payload?: unknown): Promise<void>;
  };
  readonly dialog: {
    open(options?: Record<string, unknown>): Promise<string | string[] | null>;
    save(options?: Record<string, unknown>): Promise<string | null>;
    message(message: string, options?: Record<string, unknown>): Promise<void>;
  };
  readonly path: {
    homeDir(): Promise<string>;
    downloadDir(): Promise<string>;
    appDataDir(): Promise<string>;
    join(...paths: string[]): Promise<string>;
  };
  readonly opener: {
    openUrl(url: string): Promise<void>;
    openPath(targetPath: string): Promise<void>;
  };
  readonly fs: {
    readFile(targetPath: string): Promise<Uint8Array>;
    writeFile(targetPath: string, data: Uint8Array): Promise<void>;
    writeTextFile(targetPath: string, content: string): Promise<void>;
    exists(targetPath: string): Promise<boolean>;
    mkdir(targetPath: string, options?: { recursive?: boolean }): Promise<void>;
    readDir(targetPath: string): Promise<HostDirEntry[]>;
  };
  readonly clipboard: {
    readText(): Promise<string>;
    writeText(text: string): Promise<void>;
  };
  readonly window: {
    readonly label: string;
    readonly supportsNativeControls: boolean;
    show(): Promise<void>;
    setFocus(): Promise<void>;
    minimize(): Promise<void>;
    maximize(): Promise<void>;
    unmaximize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    close(): Promise<void>;
    isVisible(): Promise<boolean>;
    isMinimized(): Promise<boolean>;
    isMaximized(): Promise<boolean>;
    isFullscreen(): Promise<boolean>;
    scaleFactor(): Promise<number>;
    startDragging(): Promise<void>;
    setZoom(factor: number): Promise<void>;
    getGeometry(): Promise<HostWindowGeometry>;
    center(): Promise<void>;
    closeWindowByLabel(label: string): Promise<boolean>;
    focusWindowByLabel(label: string): Promise<boolean>;
    listOpenWindows(): Promise<HostWindowSummary[]>;
    snapWindowToCorner(label: string, corner: HostWindowCorner): Promise<boolean>;
    getPathForFile(file: File): string;
    onResized(listener: () => void): () => void;
    onFocusChanged(listener: (focused: boolean) => void): () => void;
    onDragDropEvent(listener: (payload: HostFileDropPayload) => void): () => void;
  };
  readonly log: {
    trace(message: string): void;
    debug(message: string): void;
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
  };
}
