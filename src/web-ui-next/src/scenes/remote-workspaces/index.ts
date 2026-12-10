/** Full feature barrel. Use ./loaders from cold startup/scene registries. */
export { remoteWorkspaceLoaders, loadRemoteWorkspacesScene } from './loaders';
export { RemoteWorkspacesScene, type RemoteWorkspacesSceneProps } from './RemoteWorkspacesScene';
export { ConnectionsPanel, type ConnectionsPanelProps } from './ConnectionsPanel';
export { SshConnectionDialog, type SshConnectionDialogProps } from './SshConnectionDialog';
export { SshAuthPromptDialog, type SshAuthPromptDialogProps } from './SshAuthPromptDialog';
export { RemoteFileBrowser } from './RemoteFileBrowser';
export type { RemoteFileBrowserProps, RemoteFileBrowserAdapter, RemoteFileTarget } from './RemoteFileBrowserProps';
export { PortForwardDialog } from './PortForwardDialog';
export type { PortForwardDialogProps, PortForwardAdapter, PortForwardTarget } from './PortForwardDialogProps';
export { RemoteTerminalView, type RemoteTerminalViewProps } from './RemoteTerminalView';
export type { RemoteXtermAdapter } from './terminalRendererPort';
export { RemoteDevicesPanel, type RemoteDevicesPanelProps } from './RemoteDevicesPanel';
export type { RemoteDevicesSessionTarget, RemoteDevicesSessionActions } from './RemoteDevicesAccess';
export { createPeerMarkReadAction } from '@/domains/remote-workspaces/peerReadReceipt';
export type { PeerMarkReadAction, PeerReadReceipt, PeerReadReceiptNegotiation } from '@/domains/remote-workspaces/peerReadReceipt';
export { QrPairingModal, type QrPairingModalProps } from './QrPairingModal';
export type { RegisteredSshWorkspace, RemoteWorkspaceIntent } from '@/domains/remote-workspaces/workbench';
export type { SurfaceRef, SurfaceScope } from '@/domains/remote-workspaces/peerTypes';
