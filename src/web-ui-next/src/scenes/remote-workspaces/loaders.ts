/** Cold entry for lane ⑤. Each loader has React.lazy's { default } shape.
 * Import this module (rather than the component barrel) from a static registry. */
export const remoteWorkspaceLoaders = {
  workspaceManager: () => import('./RemoteWorkspacesScene').then(m => ({ default: m.RemoteWorkspacesScene })),
  sshConnection: () => import('./SshConnectionDialog').then(m => ({ default: m.SshConnectionDialog })),
  sshAuth: () => import('./SshAuthPromptDialog').then(m => ({ default: m.SshAuthPromptDialog })),
  files: () => import('./RemoteFileBrowser').then(m => ({ default: m.RemoteFileBrowser })),
  ports: () => import('./PortForwardDialog').then(m => ({ default: m.PortForwardDialog })),
  terminal: () => import('./RemoteTerminalView').then(m => ({ default: m.RemoteTerminalView })),
  devices: () => import('./RemoteDevicesPanel').then(m => ({ default: m.RemoteDevicesPanel })),
  pairing: () => import('./QrPairingModal').then(m => ({ default: m.QrPairingModal })),
} as const;
export const loadRemoteWorkspacesScene = remoteWorkspaceLoaders.workspaceManager;
