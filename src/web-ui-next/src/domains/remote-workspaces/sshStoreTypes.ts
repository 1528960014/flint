import type {
  SshConnectionInput, SshConnectReceipt, SshOpenedWorkspace, SshProfileInput, SshSavedConnection,
} from '@/daemon-sdk/domains/remote-workspaces/sshTypes';

export type * from '@/daemon-sdk/domains/remote-workspaces/sshTypes';

export interface SshReadiness {
  /** Matching successful SSH probe. Not a workspace ID or proof of a file/PTY service. */
  readonly connected: boolean;
  /** Proved by remote_read_dir for this connection/root; NOT filesystem.rs's workspace editor service. */
  readonly fileServiceReady: boolean;
  readonly ptyReady: boolean;
  readonly forwardingReady: boolean;
}

export interface SshStoreSnapshot extends SshReadiness {
  readonly savedConnections: readonly SshSavedConnection[];
  readonly catalogStatus: 'idle' | 'loading' | 'ready' | 'error';
  readonly busy: 'save' | 'connect' | 'open' | 'delete' | 'disconnect' | 'verify' | 'pty' | null;
  readonly connectionId: string | null;
  readonly workspaceId: string | null;
  readonly workspace: SshOpenedWorkspace | null;
  /** Confirmed remote directory (may be selected before there is a workspace). */
  readonly rootPath: string | null;
  /** Changes when previously issued file/terminal/forward views must be discarded. */
  readonly generation: number;
  /** Only locally authored messages. No configuration, credentials, stderr or RPC error objects. */
  readonly error: string | null;
}

/** Per serving surface; never share between a controller and a peer with the same SSH IDs. */
export interface SshStore {
  getSnapshot(): SshStoreSnapshot;
  subscribe(notify: () => void): () => void;
  /** Listen only while a consumer is mounted. Last release invalidates pending results. */
  start(): () => void;
  /** Invalidate in-flight requests and readiness immediately on surface loss; never reconnect implicitly. */
  invalidate(): void;
  refresh(signal?: AbortSignal): Promise<void>;
  saveConnection(profile: SshProfileInput, signal?: AbortSignal): Promise<void>;
  connect(config: SshConnectionInput, signal?: AbortSignal): Promise<SshConnectReceipt>;
  verifyFiles(connectionId: string, remotePath: string, signal?: AbortSignal): Promise<void>;
  openWorkspace(connectionId: string, remotePath: string, signal?: AbortSignal): Promise<SshOpenedWorkspace>;
  /** Explicit, user-initiated scoped PTY check. Missing on transports without a safe probe. */
  verifyPty?(connectionId: string, workspaceId: string, signal?: AbortSignal): Promise<void>;
  disconnect(connectionId: string, signal?: AbortSignal): Promise<void>;
  deleteConnection(connectionId: string, signal?: AbortSignal): Promise<void>;
}
