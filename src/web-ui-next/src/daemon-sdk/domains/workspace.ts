import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import { DaemonSdkError } from '../types/common';
import type {
  AssistantDirectoryIdentity,
  PaginatedDirectoryResult,
  ReadFileContentResult,
  WorkspaceFileScope,
  WorkspaceInfo,
  WorkspaceInfoPatch,
  WorkspaceKind,
  WorkspaceStartupState,
  WriteFileContentOptions,
} from '../types/workspace';

function normalizeWorkspaceInfo(raw: unknown): WorkspaceInfo {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (typeof rec.id !== 'string' || !rec.id || typeof rec.rootPath !== 'string' || !rec.rootPath) {
    throw new Error('Invalid workspace identity returned by daemon');
  }
  const rawKind = rec.workspaceKind ?? rec.workspace_kind ?? rec.kind;
  // Older SSH registrations can carry connection metadata without workspaceKind.
  const remote = rawKind === 'remote' || rec.workspaceType === 'remoteProject' || rec.isRemote === true ||
    rec.remote === true || (rec.remote !== null && typeof rec.remote === 'object') ||
    [rec, rec.metadata, rec.identity].some(value => {
      if (!value || typeof value !== 'object') return false;
      const row = value as Record<string, unknown>;
      return ['connectionId', 'remoteConnectionId', 'connection_id', 'remote_connection_id'].some(k => row[k] != null) ||
        (typeof row.sshHost === 'string' && row.sshHost !== '' && row.sshHost !== 'localhost');
    });
  const kind: WorkspaceKind | undefined =
    remote ? 'remote' : rawKind === 'assistant' || Boolean(rec.assistantId) ? 'assistant' : 'project';
  return {
    ...(rec as unknown as WorkspaceInfo),
    id: rec.id,
    name: typeof rec.name === 'string' ? rec.name : 'Workspace',
    rootPath: rec.rootPath,
    kind,
  };
}

function normalizeStartupState(raw: unknown): WorkspaceStartupState {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const opened = Array.isArray(rec.openedWorkspaces)
    ? rec.openedWorkspaces.map(normalizeWorkspaceInfo)
    : [];
  const recent = Array.isArray(rec.recentWorkspaces)
    ? rec.recentWorkspaces.map(normalizeWorkspaceInfo)
    : [];
  const currentWs = rec.currentWorkspace ? normalizeWorkspaceInfo(rec.currentWorkspace) : null;
  const activeWorkspaceId =
    typeof rec.activeWorkspaceId === 'string' && rec.activeWorkspaceId
      ? rec.activeWorkspaceId
      : (currentWs?.id ??
        (typeof rec.primaryAssistantWorkspaceId === 'string'
          ? rec.primaryAssistantWorkspaceId
          : null) ??
        opened[0]?.id ??
        null);
  return {
    openedWorkspaces: opened,
    recentWorkspaces: recent,
    assistantWorkspaces: Array.isArray(rec.assistantWorkspaces) ? rec.assistantWorkspaces.map(normalizeWorkspaceInfo) : undefined,
    activeWorkspaceId,
  };
}

export function createWorkspaceDomain(rpc: DaemonRpcClient = daemonRpc) {
  const text = (v: unknown) => typeof v === 'string' && v.trim() ? v : undefined;
  async function assistantRows(signal?: AbortSignal) {
    const options = { timeoutTier: 'fast', idempotent: true, signal } as const;
    let raw: unknown;
    let mixed = false;
    try {
      raw = await rpc.invoke('get_assistant_workspaces', undefined, options);
    } catch (e) {
      if (!(e instanceof DaemonSdkError) || e.kind !== 'METHOD_NOT_FOUND') throw e;
      mixed = true;
      raw = await rpc.invoke('list_workspaces', undefined, options);
    }
    const rows = Array.isArray(raw) ? raw : (raw as { workspaces?: unknown } | null)?.workspaces;
    if (!Array.isArray(rows)) throw new Error('Invalid assistant directory');
    return rows.filter((row): row is Record<string, unknown> & { id: string } => {
      if (!text(row?.id)) throw new Error('Invalid workspace identity');
      return !mixed || (row.workspaceKind ?? row.kind) === 'assistant' || !!text(row.assistantId);
    });
  }
  return {
    async initializeStartupState(signal?: AbortSignal): Promise<WorkspaceStartupState> {
      const raw = await rpc.invoke<unknown>('initialize_workspace_startup_state', undefined, {
        timeoutTier: 'standard',
        idempotent: true,
        signal,
      });
      return normalizeStartupState(raw);
    },
    async getOpened(signal?: AbortSignal): Promise<WorkspaceInfo[]> {
      const raw = await rpc.invoke<unknown[]>('get_opened_workspaces', undefined, {
        timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
      return Array.isArray(raw) ? raw.map(normalizeWorkspaceInfo) : [];
    },
    async getRecent(signal?: AbortSignal): Promise<WorkspaceInfo[]> {
      const raw = await rpc.invoke<unknown[]>('get_recent_workspaces', undefined, {
        timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
      return Array.isArray(raw) ? raw.map(normalizeWorkspaceInfo) : [];
    },
    async getAssistants(signal?: AbortSignal): Promise<WorkspaceInfo[]> {
      return (await assistantRows(signal)).map(row => normalizeWorkspaceInfo({
        kind: 'assistant', ...row,
      }));
    },
    async listAssistantIdentities(signal?: AbortSignal): Promise<AssistantDirectoryIdentity[]> {
      return (await assistantRows(signal)).map(row => {
        const identity = row.identity as Record<string, unknown> | null | undefined;
        return { id: text(row.assistantId) ?? row.id, workspaceId: row.id,
          name: text(identity?.name) ?? text(row.name) ?? text(row.assistantId) ?? row.id,
          emoji: text(identity?.emoji), engine: text(row.harnessType) };
      });
    },
    async open(path: string): Promise<WorkspaceInfo> {
      return normalizeWorkspaceInfo(await rpc.invoke<unknown>(
        'open_workspace',
        { path },
        { timeoutTier: 'standard', idempotent: false },
      ));
    },
    async openById(workspaceId: string): Promise<WorkspaceInfo> {
      return normalizeWorkspaceInfo(await rpc.invoke('open_workspace', { workspaceId }, {
        timeoutTier: 'standard', idempotent: false,
      }));
    },
    close(workspaceId: string): Promise<void> {
      return rpc.invoke<void>(
        'close_workspace',
        { workspaceId },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    async setActive(workspaceId: string): Promise<void> {
      await rpc.invoke<unknown>(
        'set_active_workspace',
        { workspaceId },
        { timeoutTier: 'fast', idempotent: false },
      );
    },
    async createAssistant(name: string, options?: { description?: string; systemPrompt?: string }): Promise<WorkspaceInfo> {
      return normalizeWorkspaceInfo(await rpc.invoke<unknown>(
        'create_assistant_workspace',
        { name, ...options },
        { timeoutTier: 'standard', idempotent: false },
      ));
    },
    deleteAssistant(workspaceId: string): Promise<void> {
      return rpc.invoke<void>(
        'delete_assistant_workspace',
        { workspaceId },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    async updateInfo(workspaceId: string, patch: WorkspaceInfoPatch): Promise<WorkspaceInfo> {
      return normalizeWorkspaceInfo(await rpc.invoke<unknown>(
        'update_workspace_info',
        { workspaceId, ...patch },
        { timeoutTier: 'standard', idempotent: false },
      ));
    },
    async listDirectoryChildren(
      path: string,
      options?: WorkspaceFileScope & { offset?: number; limit?: number },
      signal?: AbortSignal,
    ): Promise<PaginatedDirectoryResult> {
      const raw = await rpc.invoke<unknown>(
        'get_directory_children_paginated',
        { path, ...options },
        { timeoutTier: 'standard', idempotent: true, signal },
      );
      const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const rawList = Array.isArray(rec.children)
        ? rec.children
        : Array.isArray(rec.entries)
          ? rec.entries
          : [];
      const entries = rawList
        .map(item => {
          const n = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
          return {
            name: typeof n.name === 'string' ? n.name : '',
            path: typeof n.path === 'string' ? n.path : '',
            isDirectory: Boolean(n.isDirectory ?? n.is_directory),
            isSymlink: typeof n.isSymlink === 'boolean' ? n.isSymlink : undefined,
            size: typeof n.size === 'number' ? n.size : undefined,
            mtimeMs:
              typeof n.mtimeMs === 'number'
                ? n.mtimeMs
                : typeof n.lastModified === 'number'
                  ? (n.lastModified < 100_000_000_000 ? n.lastModified * 1000 : n.lastModified)
                  : undefined,
          };
        })
        .filter(e => Boolean(e.path && e.name));
      const offset = typeof rec.offset === 'number' ? rec.offset : (options?.offset ?? 0);
      const total = typeof rec.total === 'number' ? rec.total : entries.length;
      const hasMore = Boolean(rec.hasMore);
      return {
        path: typeof rec.path === 'string' ? rec.path : path,
        entries,
        total,
        hasMore,
        nextOffset:
          typeof rec.nextOffset === 'number'
            ? rec.nextOffset
            : hasMore
              ? offset + rawList.length
              : undefined,
      };
    },
    async readFileContent(
      filePath: string,
      options?: WorkspaceFileScope,
      signal?: AbortSignal,
    ): Promise<ReadFileContentResult> {
      const raw = await rpc.invoke<unknown>(
        'read_file_content',
        { filePath, ...options },
        { timeoutTier: 'standard', idempotent: true, signal },
      );
      if (typeof raw === 'string') {
        return { path: filePath, content: raw };
      }
      const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      if (typeof rec.content !== 'string') throw new Error('Missing file content in daemon response');
      return {
        path: typeof rec.path === 'string' ? rec.path : filePath,
        content: rec.content,
        encoding: typeof rec.encoding === 'string' ? rec.encoding : undefined,
        size: typeof rec.size === 'number' ? rec.size : undefined,
        truncated: typeof rec.truncated === 'boolean' ? rec.truncated : undefined,
      };
    },
    writeFileContent(filePath: string, content: string, scope?: WriteFileContentOptions): Promise<void> {
      return rpc.invoke<void>(
        'write_file_content',
        { ...scope, filePath, content },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    createFile(filePath: string, content = '', scope?: WorkspaceFileScope): Promise<void> {
      return rpc.invoke<void>(
        'create_file',
        { ...scope, filePath, content },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    createDirectory(dirPath: string, scope?: WorkspaceFileScope): Promise<void> {
      return rpc.invoke<void>(
        'create_directory',
        { ...scope, path: dirPath },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    deleteFile(targetPath: string, scope?: WorkspaceFileScope): Promise<void> {
      return rpc.invoke<void>(
        'delete_file',
        { ...scope, path: targetPath },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    renameFile(fromPath: string, toPath: string, scope?: WorkspaceFileScope): Promise<void> {
      return rpc.invoke<void>(
        'rename_file',
        { ...scope, oldPath: fromPath, newPath: toPath },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
  };
}

export const workspaceDomain = createWorkspaceDomain();
