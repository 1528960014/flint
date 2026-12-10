import { daemonEventStream, type DaemonEventStream } from '../../eventStream';
import { daemonRpc, type DaemonRpcClient } from '../../rpcClient';
import { createSshFiles } from './sshFiles';
import { createSshPorts } from './sshPorts';
import {
  configHost, connectionConfig, dockerContainer, profileConfig, savedConnection, testReport,
} from './sshProfiles';
import type {
  SshConfigLookup, SshConnectReceipt, SshConnectionInput, SshOpenedWorkspace, SshProfileInput,
  SshRemoteWorkspace, SshServerInfo, SshWslDistributions,
} from './sshTypes';
import { array, bool, check, createSshWire, id, optional, record, remotePath, string, unit } from './sshWire';

export type * from './sshTypes';

/** One RPC/event pair for one serving surface. No local filesystem or shell fallback. */
export function createSshApi(
  rpc: Pick<DaemonRpcClient, 'invoke'> = daemonRpc,
  events: Pick<DaemonEventStream, 'listen' | 'onStateChange'> = daemonEventStream,
) {
  const wire = createSshWire(rpc);
  const files = createSshFiles(wire, events);
  async function getWorkspaceInfo(signal?: AbortSignal): Promise<SshRemoteWorkspace | null> {
    const raw = await wire('remote_get_workspace_info', undefined, signal);
    if (raw === null) return null;
    const row = record(raw);
    return { workspaceId: optional(row.workspaceId, id), connectionId: id(row.connectionId),
      connectionName: string(row.connectionName), remotePath: remotePath(row.remotePath),
      sshHost: optional(row.sshHost, string) };
  }
  return {
    async listSaved(signal?: AbortSignal) {
      const rows = array(await wire('ssh_list_saved_connections', undefined, signal)).map(savedConnection);
      check(new Set(rows.map(row => row.id)).size === rows.length);
      return rows;
    },
    async saveConnection(profile: SshProfileInput, signal?: AbortSignal) {
      const metadata = profileConfig(profile);
      // save deserializes SshAuthMethod, not SavedAuthType. Construct the empty
      // serde fields here; never persist transient credentials from a structurally wider input.
      const auth = metadata.auth;
      const config: SshConnectionInput = { ...metadata, auth: auth.type === 'Password'
        ? { type: 'Password', password: '' } : auth.type === 'KeyboardInteractive'
          ? { type: 'KeyboardInteractive', responses: [] } : auth };
      unit(await wire('ssh_save_connection', { config }, signal));
    },
    async deleteConnection(connectionId: string, signal?: AbortSignal) {
      unit(await wire('ssh_delete_connection', { connectionId: id(connectionId) }, signal));
    },
    async connect(config: SshConnectionInput, signal?: AbortSignal): Promise<SshConnectReceipt> {
      const request = connectionConfig(config, 'connect');
      const row = record(await wire('ssh_connect', { config: request }, signal, 'long'));
      if (!bool(row.success)) return { success: false, error: '宿主未能建立 SSH 连接。' };
      check(id(row.connectionId) === request.id);
      // A probe can print arbitrary banners/environment data in serverInfo. It is not identity evidence.
      return { success: true, connectionId: request.id };
    },
    async disconnect(connectionId: string, signal?: AbortSignal) {
      unit(await wire('ssh_disconnect', { connectionId: id(connectionId) }, signal));
    },
    async isConnected(connectionId: string, signal?: AbortSignal) {
      return bool(await wire('ssh_is_connected', { connectionId: id(connectionId) }, signal));
    },
    async getServerInfo(connectionId: string, signal?: AbortSignal): Promise<SshServerInfo | null> {
      const raw = await wire('ssh_get_server_info', { connectionId: id(connectionId) }, signal);
      if (raw === null) return null;
      const row = record(raw);
      const osType = id(row.osType), hostname = id(row.hostname), homeDir = id(row.homeDir);
      // Probe stdout is untrusted: only the advertised metadata, never banners or diagnostics.
      check(/^[\w.+-]+$/u.test(osType) && /^[\p{L}\p{N}_.:%[\]-]+$/u.test(hostname));
      check(/^(?:\/|[a-z]:[\\/]|\\\\[^\\]+\\)/iu.test(homeDir));
      return { osType, hostname, homeDir };
    },
    async testConnection(config: SshConnectionInput, signal?: AbortSignal) {
      return testReport(await wire('ssh_test_connection', { config: connectionConfig(config, 'test') }, signal, 'long'));
    },
    async listConfigHosts(signal?: AbortSignal) {
      return array(await wire('ssh_list_config_hosts', undefined, signal)).map(configHost);
    },
    async getConfig(host: string, signal?: AbortSignal): Promise<SshConfigLookup> {
      const row = record(await wire('ssh_get_config', { host: id(host) }, signal));
      return bool(row.found) ? { found: true, config: configHost(row.config) } : { found: false };
    },
    async listDockerContainers(config: SshConnectionInput, signal?: AbortSignal) {
      const request = connectionConfig(config, 'discover');
      return array(await wire('ssh_list_docker_containers', { config: request }, signal, 'long')).map(dockerContainer);
    },
    async listWslDistributions(signal?: AbortSignal): Promise<SshWslDistributions> {
      const row = record(await wire('ssh_list_wsl_distributions', undefined, signal));
      return { supported: bool(row.supported), distributions: array(row.distributions).map(id) };
    },
    ...files,
    getWorkspaceInfo,
    async openWorkspace(connectionId: string, path: string, signal?: AbortSignal): Promise<SshOpenedWorkspace> {
      const target = { connectionId: id(connectionId), remotePath: remotePath(path) };
      // remote_open_workspace alone would accept even a disconnected saved ID or a nonexistent path.
      await files.readDir(target.connectionId, target.remotePath, signal);
      unit(await wire('remote_open_workspace', target, signal));
      const workspace = await getWorkspaceInfo(signal);
      check(workspace !== null && workspace.connectionId === target.connectionId &&
        workspace.remotePath === target.remotePath && workspace.workspaceId !== undefined);
      return { ...workspace, workspaceId: workspace.workspaceId };
    },
    ...createSshPorts(wire),
    onTransportChange(notify: (ready: boolean) => void) {
      return events.onStateChange(state => notify(state === 'ready'));
    },
  };
}

export const sshApi = createSshApi();
export type SshApi = ReturnType<typeof createSshApi>;
