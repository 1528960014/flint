import { createRemoteWorkbenchRegistry, type RegisteredSshWorkspace } from '@/daemon-sdk/domains/remote-workspaces/workbenchRegistry';
import type { SurfaceRef } from './peerTypes';

export type { RegisteredSshWorkspace };
export interface RemoteWorkspaceIntent extends RegisteredSshWorkspace {
  surface: SurfaceRef;
  /** Validate again after awaits in the integrating workbench (scope/receipt may have changed). */
  generation: number;
  signal: AbortSignal;
  assertCurrent(): void;
}
export const remoteWorkbench = createRemoteWorkbenchRegistry();

export function localSshIntent(workspace: RegisteredSshWorkspace,
  owner: Pick<RemoteWorkspaceIntent, 'generation' | 'signal' | 'assertCurrent'>): RemoteWorkspaceIntent {
  return { ...workspace, ...owner, surface: {
    control: { kind: 'local' }, execution: { kind: 'ssh', connectionId: workspace.connectionId },
  } };
}
