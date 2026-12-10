/** SSH schemas for remote_spark_voice.rs. A connection identifies a transport;
 * a workspace is a separate daemon-issued record. Neither is a peer device ID. */
export type SshProfileAuth =
  | { type: 'Password' }
  | { type: 'PrivateKey'; keyPath: string; certificatePath?: string }
  | { type: 'Agent'; keyFingerprint?: string; fallbackKeyPath?: string }
  | { type: 'KeyboardInteractive' }
  | { type: 'None' };

export type SshRequestAuth =
  | { type: 'Password'; password: string }
  | (Extract<SshProfileAuth, { type: 'PrivateKey' }> & { passphrase?: string })
  | { type: 'KeyboardInteractive'; responses: string[] }
  | Extract<SshProfileAuth, { type: 'Agent' | 'None' }>;

export type SshContainerAccess = 'sshd' | 'docker-exec' | 'auto';
export interface SshEndpoint {
  id: string;
  name: string;
  host: string;
  username: string;
  port: number;
  defaultWorkspace?: string;
  proxyJump?: string;
  options?: { connectTimeoutSecs: number; authTimeoutSecs: number; authAttempts: number; connectAttempts: number };
  container?: { name: string; access: SshContainerAccess; local: boolean; dockerPath: string;
    shell: string; user?: string; interactive: boolean };
  wsl?: { distribution: string; user?: string };
}

export interface SshConnectionInput extends SshEndpoint { auth: SshRequestAuth }
/** Only method metadata goes to ssh_save_connection, never an authentication secret. */
export interface SshProfileInput extends SshEndpoint { auth: SshProfileAuth }
export interface SshSavedConnection extends SshEndpoint {
  authType: SshProfileAuth;
  lastConnected?: number;
  /** An opaque host-owned command may contain credentials; never copy it to the UI. */
  hasProxyCommand?: true;
}

export interface SshServerInfo { osType: string; hostname: string; homeDir: string }
export type SshConnectReceipt =
  | { success: true; connectionId: string; serverInfo?: SshServerInfo }
  | { success: false; error: string };
export interface SshTestReport {
  success: boolean;
  stages: { id: string; label: string; success: boolean; error?: string }[];
  serverInfo?: SshServerInfo;
  resolvedContainerAccess?: SshContainerAccess;
}
export interface SshConfigHost {
  host: string; hostname?: string; port?: number; user?: string; identityFile?: string;
  certificateFile?: string; agent?: boolean; proxyJump?: string;
}
export type SshConfigLookup = { found: false } | { found: true; config: SshConfigHost };
export interface SshDockerContainer { id: string; name: string; image: string; status: string; state: string }
export interface SshWslDistributions { supported: boolean; distributions: string[] }

export interface SshRemoteWorkspace {
  workspaceId?: string;
  connectionId: string;
  connectionName: string;
  remotePath: string;
  sshHost?: string;
}
export type SshOpenedWorkspace = SshRemoteWorkspace & { workspaceId: string };
export interface SshFileEntry {
  name: string; path: string; isDir: boolean; isFile: boolean; isSymlink: boolean;
  size?: number; modified?: number;
}
export interface SshTreeNode { name: string; path: string; isDir: boolean; children?: SshTreeNode[] }
export type SshTransferDirection = 'upload' | 'download';
export interface SshTransferRequest {
  connectionId: string; remotePath: string; localPath: string; transferId: string;
}
export interface SshTransferProgress { transferId: string; bytes: number; total: number }
export interface SshListeningPort { port: number; bindAddress: string; process?: string; pid?: number }
export interface SshPortForwardRequest {
  connectionId: string; remotePort: number; remoteHost?: string; localPort?: number; exposeOnLan?: boolean; label?: string;
}
/** A daemon record, NOT proof of a bound listener or working tunnel. */
export interface SshPortForward {
  id: string; connectionId: string; direction: 'local' | 'remote' | 'dynamic'; label?: string;
  localHost: string; localPort: number; requestedLocalPort?: number; remoteHost: string;
  remotePort: number; activeConnections: number; totalConnections: number; lastError?: string;
}
