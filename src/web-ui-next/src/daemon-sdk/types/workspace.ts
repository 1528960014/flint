export type WorkspaceKind = 'project' | 'assistant' | 'remote';

export interface WorkspaceInfo {
  id: string;
  name: string;
  rootPath: string;
  kind?: WorkspaceKind;
  assistantId?: string;
  avatar?: string;
  lastOpenedAt?: number;
  isPinned?: boolean;
  metadata?: Record<string, unknown>;
}

export interface WorkspaceStartupState {
  openedWorkspaces: WorkspaceInfo[];
  recentWorkspaces: WorkspaceInfo[];
  activeWorkspaceId: string | null;
}

export interface DirectoryEntryNode {
  name: string;
  path: string;
  isDirectory: boolean;
  isSymlink?: boolean;
  size?: number;
  mtimeMs?: number;
}

export interface PaginatedDirectoryResult {
  path: string;
  entries: DirectoryEntryNode[];
  total: number;
  hasMore: boolean;
  nextOffset?: number;
}

export interface ReadFileContentResult {
  path: string;
  content: string;
  encoding?: string;
  size?: number;
  truncated?: boolean;
}
