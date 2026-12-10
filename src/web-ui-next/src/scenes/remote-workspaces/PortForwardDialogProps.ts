import type { RefObject } from 'react';
import type { PortForwardAdapter } from '@/domains/remote-workspaces/PortForwardAccess';

export type { PortForwardAdapter, PortForwardListener, PortForwardRecord, PortForwardRequest,
  PortForwardTarget } from '@/domains/remote-workspaces/PortForwardAccess';

export interface PortForwardDialogProps {
  open: boolean;
  onClose: () => void;
  connectionId: string | null;
  workspaceId: string | null;
  /** Include serving surface/activation generation when IDs can recur. */
  scopeKey?: string;
  connected: boolean;
  portProbeReady: boolean;
  /** Standalone daemon is registry-only, not live. A forwardId is NOT proof of a tunnel. */
  forwarding: 'unsupported' | 'registry-only' | 'live';
  /** A peer requires its own transport-bound adapter. Never route its paths or IDs locally. */
  surface?: 'controller' | 'peer';
  adapter?: PortForwardAdapter;
  returnFocusRef?: RefObject<HTMLElement | null>;
}
