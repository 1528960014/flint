import type { SshFileEntry, SshTransferDirection, SshTransferProgress } from '@/daemon-sdk/domains/remote-workspaces/sshTypes';

/** A workspace may be null while the caller is choosing its first remote directory.
 * scopeKey distinguishes serving surfaces/reconnect generations with otherwise identical IDs. */
export interface RemoteFileTarget {
  connectionId: string;
  workspaceId: string | null;
  scopeKey?: string;
}

export type RemoteFileEntry = SshFileEntry;
export type RemoteFileDirection = SshTransferDirection;
export interface RemoteFileTransferRequest extends RemoteFileTarget {
  direction: RemoteFileDirection;
  transferId: string;
  localPath: string;
  remotePath: string;
}

export interface RemoteFileTransferPort {
  /** Controller-side, single regular file. These pickers never resolve a REMOTE path. */
  pickUpload(signal: AbortSignal): Promise<{ localPath: string; name: string } | null>;
  pickDownload(suggestedName: string, signal: AbortSignal): Promise<string | null>;
  listen(request: RemoteFileTransferRequest, onProgress: (event: SshTransferProgress) => void): () => void;
  /** Resolves only on host completion, not on a progress event or a cancel request. */
  run(request: RemoteFileTransferRequest): Promise<'completed' | 'cancelled'>;
  cancel(request: RemoteFileTransferRequest): Promise<void>;
}

export interface RemoteFileBrowserAdapter {
  readDir(target: RemoteFileTarget, path: string, signal: AbortSignal): Promise<readonly RemoteFileEntry[]>;
  /** Omit unless this transport binds both endpoints and supports progress AND real cancellation. */
  transfer?: RemoteFileTransferPort;
}

