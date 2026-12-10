/** Public DevicesPanel contract. No raw relay envelopes, credentials or pairing payloads. */
export type ControlSurface =
  | { readonly kind: 'local' }
  | { readonly kind: 'peer'; readonly deviceId: string };

export type ExecutionLocation =
  | { readonly kind: 'local' }
  | { readonly kind: 'ssh'; readonly connectionId: string; readonly sshHost?: string };

/** The machine being controlled and the workspace execution location are independent. */
export interface SurfaceRef {
  readonly control: ControlSurface;
  readonly execution: ExecutionLocation;
}

export interface SurfaceScope extends SurfaceRef {
  readonly surfaceId: string;
  readonly epoch: number;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

export interface PeerDevice {
  readonly deviceId: string;
  readonly name: string;
  readonly kind: string | null;
  readonly local: boolean;
  /** Directory/presence hint, not a handshake or authorization receipt. */
  readonly online: boolean;
  readonly compatible: boolean | null;
}

export type PeerHealth = 'connecting' | 'starting' | 'ready' | 'reconnecting' | 'refused' | 'unavailable';
export interface PeerConnectionState {
  readonly deviceId: string;
  readonly health: PeerHealth;
  readonly failures: number;
  readonly hostKind: 'desktop' | 'cli' | null;
}

export interface PeerDevicesSnapshot {
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  /** Inbound permission on THIS device. null = not known/confirmed. */
  readonly allowed: boolean | null;
  readonly account: 'unknown' | 'signed-out' | 'expired' | 'signed-in';
  readonly devices: readonly PeerDevice[];
  readonly connections: readonly PeerConnectionState[];
  /** User selection, not a capability. Never silently route a lost peer to controller-local tools. */
  readonly controlIntent: 'local' | 'peer';
  readonly active: SurfaceScope;
  /** Safe display text only. */
  readonly error: string | null;
}

export interface PeerCatalogWorkspace {
  readonly workspaceId: string;
  readonly name: string;
  readonly rootPath: string;
  readonly surface: SurfaceRef;
}

export interface PeerHistoryRow {
  readonly sessionId: string;
  readonly title: string;
  readonly updatedAt: number | null;
}
export interface PeerHistoryPage {
  readonly sessions: readonly PeerHistoryRow[];
  readonly nextCursor: string | null;
  readonly total: number | null;
  /** Supersedes previously accumulated pages when the host's catalog changes. */
  readonly reset: boolean;
}

/** Lease for one explicitly selected host; releasing it invalidates outstanding reads. */
export interface DeviceCatalog {
  listWorkspaces(): Promise<readonly PeerCatalogWorkspace[]>;
  listHistory(workspaceId: string, cursor?: string): Promise<PeerHistoryPage>;
  dispose(): void;
}

export type PeerSessionState = 'pending' | 'live' | 'unavailable' | 'reconnecting';

export interface PeerDevices {
  /** React: useEffect(() => devices.start(), [devices]); useSyncExternalStore below. */
  start(): () => void;
  subscribe(notify: () => void): () => void;
  getSnapshot(): PeerDevicesSnapshot;
  refresh(): Promise<void>;
  setAllowed(allowed: boolean): Promise<void>;
  /** Explicitly select a peer; only a matching ping + acknowledged attach yields ready. */
  connect(deviceId: string): Promise<void>;
  selectLocal(): void;
  disconnect(deviceId: string): Promise<void>;
  /** Stops local use first. Offline daemon deletion cannot attest relay-wide revocation. */
  revokeDevice(deviceId: string): Promise<'directory-removed'>;
  /** No control attachment, mutation, picker, or implicit switch to the local host. */
  openCatalog(control: ControlSurface): DeviceCatalog;
  /** Active peer only. A subscription id (or ready with live:false) is NOT live. */
  watchSession(sessionId: string, notify: (state: PeerSessionState) => void): () => void;
}
