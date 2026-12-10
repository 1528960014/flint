import type { RemoteFileBrowserAdapter, RemoteFileTarget } from '@/domains/remote-workspaces/RemoteFileAccess';

export type { RemoteFileBrowserAdapter, RemoteFileTarget, RemoteFileEntry, RemoteFileDirection,
  RemoteFileTransferPort, RemoteFileTransferRequest } from '@/domains/remote-workspaces/RemoteFileAccess';

export interface RemoteFileBrowserProps {
  connectionId: string | null;
  workspaceId: string | null;
  /** Absolute POSIX browsing root on this SSH connection; never a local path hint. */
  rootPath: string;
  connected: boolean;
  fileServiceReady: boolean;
  transferReady?: boolean;
  scopeKey?: string;
  /** A peer requires its own transport-bound adapter. Never route its paths or IDs locally. */
  surface?: 'controller' | 'peer';
  adapter?: RemoteFileBrowserAdapter;
  selectDirectoriesOnly?: boolean;
  onSelect?: (remotePath: string, target: RemoteFileTarget) => void;
  className?: string;
}
