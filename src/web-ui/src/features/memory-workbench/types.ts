export type MemoryScopeId = 'global' | 'project' | 'assistant';

export type MemoryDurability = 'evergreen' | 'episodic';

export interface MemoryEntry {
  id: string;
  scope: MemoryScopeId;
  title: string;
  text: string;
  durability: MemoryDurability;
  pinned: boolean;
  tags: string[];
  source?: string;
  createdAt: string;
  updatedAt: string;
  supersededBy?: string | null;
  supersededAt?: string | null;
}

export interface MemoryScopeDescriptor {
  id: MemoryScopeId;
  entryCount: number;
  evergreenCount: number;
  episodicCount: number;
  path?: string;
}

export interface MemoryWorkbenchSnapshot {
  entries: MemoryEntry[];
  scopes: MemoryScopeDescriptor[];
  generatedAt: string;
}

export interface MemoryEntryPatch {
  title?: string;
  text?: string;
  durability?: MemoryDurability;
  pinned?: boolean;
}

export type MemoryConsolidationFileStatus = 'added' | 'modified' | 'removed';

export interface MemoryConsolidationFileDiff {
  path: string;
  status: MemoryConsolidationFileStatus;
  diff: string;
}

export interface MemoryConsolidationDiff {
  commitId: string;
  committedAt: string;
  summary: string;
  files: MemoryConsolidationFileDiff[];
}

export interface MemoryRollbackResult {
  commitId: string;
  restoredFiles: number;
}

export interface MemoryCloudEmbeddingConfig {
  enabled: boolean;
  endpoint: string;
  model: string;
  hasApiKey?: boolean;
  apiKeyMasked?: string;
}

export interface MemoryCloudEmbeddingWriteConfig {
  enabled: boolean;
  endpoint: string;
  model: string;
  apiKey?: string;
}

export interface MemoryCloudEmbeddingTestRequest {
  endpoint: string;
  model: string;
  apiKey?: string;
}

export interface MemoryCloudEmbeddingTestResult {
  ok: boolean;
  latencyMs: number;
  model: string;
  dimensions?: number;
}

export interface MemoryTargetContext {
  workspaceId?: string;
  workspacePath?: string;
  assistantId?: string;
  assistantRoot?: string;
  isAssistantWorkspace?: boolean;
}

export interface MemoryListOptions extends MemoryTargetContext {
  scope?: MemoryScopeId | 'all';
  includeSuperseded?: boolean;
}

export interface MemorySearchOptions extends MemoryTargetContext {
  query: string;
  scope?: MemoryScopeId;
  limit?: number;
  includeSuperseded?: boolean;
  durability?: MemoryDurability;
}

export interface MemorySearchHit {
  entry: MemoryEntry;
  score: number;
  matchedBy: 'keyword' | 'semantic' | 'hybrid';
}

export interface MemoryRememberInput extends MemoryTargetContext {
  scope: MemoryScopeId;
  text: string;
  title?: string;
}
