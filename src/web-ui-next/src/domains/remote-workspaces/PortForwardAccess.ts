import type { SshListeningPort, SshPortForward } from '@/daemon-sdk/domains/remote-workspaces/sshTypes';

export interface PortForwardTarget {
  connectionId: string;
  workspaceId: string | null;
  scopeKey?: string;
}

export type PortForwardListener = SshListeningPort;
export type PortForwardRecord = Pick<SshPortForward, 'id' | 'connectionId' | 'direction' | 'localHost' | 'localPort' | 'remoteHost' | 'remotePort' | 'requestedLocalPort' | 'lastError' | 'label'>;

export interface PortForwardRequest {
  remoteHost: string;
  remotePort: number;
  localPort?: number;
  exposeOnLan: boolean;
}

export interface PortForwardAdapter {
  probe(target: PortForwardTarget, signal: AbortSignal): Promise<readonly PortForwardListener[]>;
  list(target: PortForwardTarget, signal: AbortSignal): Promise<readonly PortForwardRecord[]>;
  start(target: PortForwardTarget, request: PortForwardRequest): Promise<PortForwardRecord>;
  stop(target: PortForwardTarget, forwardId: string): Promise<void>;
}

