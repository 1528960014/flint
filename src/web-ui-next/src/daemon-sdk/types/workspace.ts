export type WorkspaceKind = 'project' | 'assistant' | 'remote';

export interface WorkspaceInfo {
  id: string;
  name: string;
  rootPath: string;
  kind?: WorkspaceKind;
  assistantId?: string;
  workspaceKind?: string;
  description?: string | null;
  identity?: { name?: string; avatar?: string; emoji?: string } | null;
  harnessModelId?: string | null;
  isAvailable?: boolean;
  status?: string | null;
  harnessType?: string | null;
  avatar?: string;
  lastOpenedAt?: number;
  isPinned?: boolean;
  metadata?: Record<string, unknown>;
}

/** Display-only legacy directory entries need not have a usable filesystem root. */
export interface AssistantDirectoryIdentity {
  id: string;
  workspaceId: string;
  name: string;
  emoji?: string;
  engine?: string;
}

export interface WorkspaceFileScope {
  workspaceId?: string;
  workspacePath?: string;
}

export interface WriteFileContentOptions extends WorkspaceFileScope {
  expectedHash?: string;
}

export interface WorkspaceInfoPatch {
  name?: string;
  description?: string | null;
  tags?: string[];
  relatedPaths?: unknown[];
  harnessType?: string | null;
  harnessModelId?: string | null;
  harnessProfileDir?: string | null;
  identity?: Record<string, unknown> | null;
}

export interface WorkspaceStartupState {
  assistantWorkspaces?: WorkspaceInfo[];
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
