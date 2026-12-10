import type { RefObject } from 'react';
import type { SshDockerContainer } from '@/domains/remote-workspaces/sshStoreTypes';

// Keep the editor on the same metadata-only save contract as the store.
// One-time credentials belong exclusively to the test/connect/discovery input.
export type {
  SshConfigHost, SshConnectionInput, SshConnectReceipt, SshProfileAuth, SshProfileInput,
  SshRequestAuth, SshSavedConnection, SshTestReport, SshWslDistributions,
} from '@/domains/remote-workspaces/sshStoreTypes';
export type SshContainerChoice = Pick<SshDockerContainer, 'id' | 'name'>;
export type SshTarget = 'ssh' | 'remoteDocker' | 'localDocker' | 'containerSshd' | 'wsl';

export interface SshDialogProps {
  open: boolean;
  /** Include the serving surface identity and its activation generation. */
  scopeKey: string;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Only enable after the serving host has confirmed non-batch authentication. */
  interactiveAuth?: boolean;
  /** Optional picker on the serving host; returns a PATH, never key bytes. */
  onPickKeyPath?: (kind: 'privateKey' | 'certificate' | 'fallbackKey', signal: AbortSignal) => Promise<string | null>;
}
