import { daemonRpc, type DaemonRpcClient } from '../rpcClient';

type Scope = { workspaceId?: string | null; workspacePath?: string | null };
type Row = Record<string, unknown>;
type Action = 'start' | 'stop' | 'restart';

function workspace(scope?: Scope) {
  return {
    ...(scope?.workspaceId ? { workspaceId: scope.workspaceId } : {}),
    ...(scope?.workspacePath ? { workspacePath: scope.workspacePath } : {}),
  };
}

function records(value: unknown, key: string): Row[] {
  if (!Array.isArray(value) || !value.every(r => typeof r?.[key] === 'string' && r[key])) {
    throw new Error('Invalid extension records: missing ' + key);
  }
  return value;
}

function disabledKeys(value: Row): Set<string> {
  const user = value?.globallyDisabledUserSkillKeys;
  const project = value?.globallyDisabledProjectSkillKeys;
  if (!Array.isArray(user) || !Array.isArray(project)) throw new Error('Invalid global skill settings');
  return new Set([...user, ...project]);
}

export function createExtensionsDomain(rpc: DaemonRpcClient = daemonRpc) {
  const read = <T>(command: string, request?: Row, signal?: AbortSignal) =>
    rpc.invoke<T>(command, request ? { request } : undefined, { timeoutTier: 'standard', idempotent: true, signal });
  const write = <T>(command: string, request: Row) =>
    rpc.invoke<T>(command, { request }, { timeoutTier: 'heavy', idempotent: false });

  return {
    async listSkills(scope?: Scope, signal?: AbortSignal) {
      const [skills, settings] = await Promise.all([
        read<unknown>('get_skill_configs', workspace(scope), signal),
        read<Row>('get_global_skill_settings', workspace(scope), signal),
      ]);
      return { skills: records(skills, 'key'), disabled: disabledKeys(settings) };
    },
    async setSkillDisabled(skillKey: string, disabled: boolean, scope?: Scope) {
      return disabledKeys(await write<Row>('set_global_skill_disabled', { ...workspace(scope), skillKey, disabled }));
    },
    async listMcpServers(signal?: AbortSignal) {
      return records(await read<unknown>('get_mcp_servers', undefined, signal), 'id');
    },
    async toggleMcpServer(serverId: string, enabled: boolean) {
      const info = await write<Row>('toggle_mcp_server', { serverId, enabled });
      if (info?.id !== serverId || info.enabled !== enabled) throw new Error('MCP toggle not confirmed');
      return info;
    },
    async controlMcpServer(serverId: string, action: Action) {
      const commands = { start: 'start_mcp_server', stop: 'stop_mcp_server', restart: 'restart_mcp_server' } as const;
      await write<null>(commands[action], { serverId });
      const info = await read<Row>('get_mcp_server', { serverId });
      if (info?.id !== serverId) throw new Error('Missing MCP server after ' + action);
      return info;
    },
  };
}

export const extensionsDomain = createExtensionsDomain();
