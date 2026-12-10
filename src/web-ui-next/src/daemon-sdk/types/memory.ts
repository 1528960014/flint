/** Session handoff memory is not a workbench scope. */
export type MemoryScope = 'global' | 'project' | 'assistant';
export type MemoryScopeFilter = MemoryScope | 'all';
export type MemoryDurability = 'evergreen' | 'episodic';

/**
 * Paths belong to the executing daemon, not to an SSH workspace or controller.
 * No sessionId: searching "all" in the workbench must not include private handoffs.
 */
export interface MemoryContext {
  workspacePath?: string;
  isAssistantWorkspace?: boolean;
  assistantRoot?: string;
}

export interface MemoryEntry {
  id: string;
  scope: MemoryScope;
  title: string;
  text: string;
  durability: MemoryDurability;
  pinned: boolean;
  tags: string[];
  source?: string | null;
  createdAt: string;
  updatedAt: string;
  supersededBy?: string | null;
  supersededAt?: string | null;
}

export interface MemoryScopeDescriptor {
  id: MemoryScope;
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

export interface MemoryListRequest extends MemoryContext {
  scope?: MemoryScopeFilter;
  includeSuperseded?: boolean;
}

export interface MemorySearchRequest extends MemoryListRequest {
  query: string;
  limit?: number;
  durability?: MemoryDurability;
}

export interface MemorySearchHit {
  entry: MemoryEntry;
  score: number;
  matchedBy: 'keyword' | 'semantic' | 'hybrid';
  ftsRank?: number | null;
  semanticRank?: number | null;
  similarity?: number | null;
}

export interface MemorySearchResponse {
  query: string;
  hits: MemorySearchHit[];
  degraded?: string | null;
  candidateCount: number;
  embeddingModel?: string | null;
}

export interface MemoryRememberRequest extends MemoryContext {
  scope: MemoryScope;
  text: string;
  title?: string;
  durability?: MemoryDurability;
  pinned?: boolean;
  tags?: string[];
  topic?: string;
  /** Creates a new entry and marks this id superseded; not an in-place tag edit. */
  supersedes?: string;
}

/** Tags are set on remember; Rust's MemoryEntryPatch does not accept tags or scope. */
export type MemoryEntryPatch = Partial<Pick<MemoryEntry, 'title' | 'text' | 'durability' | 'pinned'>>;

export interface MemoryForgetRequest extends MemoryContext {
  id: string;
}

export interface MemoryUpdateRequest extends MemoryForgetRequest {
  patch: MemoryEntryPatch;
}

export interface MemoryConsolidateRequest extends MemoryContext {
  scope: MemoryScope;
}

export interface MemoryConsolidationResult {
  changed: boolean;
  summary: string;
}

export interface MemoryApi {
  list(request?: MemoryListRequest, signal?: AbortSignal): Promise<MemoryWorkbenchSnapshot>;
  search(request: MemorySearchRequest, signal?: AbortSignal): Promise<MemorySearchResponse>;
  remember(request: MemoryRememberRequest): Promise<MemoryEntry>;
  updateEntry(request: MemoryUpdateRequest): Promise<MemoryEntry>;
  forgetEntry(request: MemoryForgetRequest): Promise<boolean>;
  consolidate(request: MemoryConsolidateRequest): Promise<MemoryConsolidationResult>;
  /** Invalidation only: refresh from the daemon; the event is not an entry or a snapshot. */
  onUpdated(listener: () => void): () => void;
}
