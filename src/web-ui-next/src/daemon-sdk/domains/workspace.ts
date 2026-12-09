import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type {
  PaginatedDirectoryResult,
  ReadFileContentResult,
  WorkspaceInfo,
  WorkspaceKind,
  WorkspaceStartupState,
} from '../types/workspace';

function normalizeWorkspaceInfo(raw: unknown): WorkspaceInfo {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rawKind = rec.kind ?? rec.workspaceKind;
  const kind: WorkspaceKind | undefined =
    rawKind === 'assistant' || Boolean(rec.assistantId)
      ? 'assistant'
      : rawKind === 'remote'
        ? 'remote'
        : 'project';
  return {
    ...(rec as unknown as WorkspaceInfo),
    id: typeof rec.id === 'string' ? rec.id : '',
    name: typeof rec.name === 'string' ? rec.name : 'Workspace',
    rootPath: typeof rec.rootPath === 'string' ? rec.rootPath : '',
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
    activeWorkspaceId,
  };
}

export function createWorkspaceDomain(rpc: DaemonRpcClient = daemonRpc) {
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
      const raw = await rpc.invoke<unknown[]>('get_assistant_workspaces', undefined, {
        timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
      return Array.isArray(raw) ? raw.map(normalizeWorkspaceInfo) : [];
    },
    open(path: string): Promise<WorkspaceInfo> {
      return rpc.invoke<WorkspaceInfo>(
        'open_workspace',
        { path },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    close(workspaceId: string): Promise<void> {
      return rpc.invoke<void>(
        'close_workspace',
        { workspaceId },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    setActive(workspaceId: string): Promise<void> {
      return rpc.invoke<void>(
        'set_active_workspace',
        { workspaceId },
        { timeoutTier: 'fast', idempotent: false },
      );
    },
    createAssistant(name: string, options?: Record<string, unknown>): Promise<WorkspaceInfo> {
      return rpc.invoke<WorkspaceInfo>(
        'create_assistant_workspace',
        { name, ...options },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    deleteAssistant(workspaceId: string): Promise<void> {
      return rpc.invoke<void>(
        'delete_assistant_workspace',
        { workspaceId },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    updateInfo(workspaceId: string, patch: Partial<WorkspaceInfo>): Promise<WorkspaceInfo> {
      return rpc.invoke<WorkspaceInfo>(
        'update_workspace_info',
        { workspaceId, ...patch },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    async listDirectoryChildren(
      path: string,
      options?: { offset?: number; limit?: number; includeHidden?: boolean },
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
                  ? n.lastModified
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
              ? offset + entries.length
              : undefined,
      };
    },
    async readFileContent(
      filePath: string,
      options?: { offset?: number; limit?: number; workspacePath?: string; workspaceId?: string },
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
      return {
        path: typeof rec.path === 'string' ? rec.path : filePath,
        content: typeof rec.content === 'string' ? rec.content : '',
        encoding: typeof rec.encoding === 'string' ? rec.encoding : undefined,
        size: typeof rec.size === 'number' ? rec.size : undefined,
        truncated: typeof rec.truncated === 'boolean' ? rec.truncated : undefined,
      };
    },
    writeFileContent(filePath: string, content: string): Promise<void> {
      return rpc.invoke<void>(
        'write_file_content',
        { filePath, content },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    createFile(filePath: string, content = ''): Promise<void> {
      return rpc.invoke<void>(
        'create_file',
        { filePath, content },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    createDirectory(dirPath: string): Promise<void> {
      return rpc.invoke<void>(
        'create_directory',
        { dirPath },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    deleteFile(targetPath: string): Promise<void> {
      return rpc.invoke<void>(
        'delete_file',
        { targetPath },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    renameFile(fromPath: string, toPath: string): Promise<void> {
      return rpc.invoke<void>(
        'rename_file',
        { fromPath, toPath },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
  };
}

export const workspaceDomain = createWorkspaceDomain();
