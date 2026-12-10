export type SessionLifecycleState =
  | 'idle'
  | 'running'
  | 'streaming'
  | 'waiting_approval'
  | 'waiting_question'
  | 'error'
  | 'archived';

export interface SessionMetadata {
  sessionId: string;
  workspacePath?: string;
  workspaceId?: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  turnCount?: number;
  messageCount?: number;
  /** Explicit daemon visibility / internal subagent relationship. */
  navigationHidden?: boolean;
  pinned?: boolean;
  archived?: boolean;
  state?: SessionLifecycleState;
  modelId?: string;
  mode?: string;
  parentSessionId?: string;
  relationshipKind?: string;
}

export interface SessionScope { workspacePath?: string; workspaceId?: string; remoteConnectionId?: string; remoteSshHost?: string }
export interface SessionCatalogQuery {
  workspaceId: string; ordering: 'created' | 'updated'; source: string;
  sources?: string[]; sortTimestamps?: Record<string, number>;
}
export interface SessionPageRequest extends SessionScope {
  cursor?: string; limit?: number; sessionIds?: string[]; query?: SessionCatalogQuery; refreshExternalDiscovery?: boolean;
}
export interface SessionActivity {
  sessionId: string; execution: string; activeTurnId?: string; pendingApprovals: number; pendingQuestions: number;
}
export interface SessionListPage {
  totalTopLevelCount?: number;
  loadedTopLevelCount?: number;
  activities?: SessionActivity[];
  catalogReset?: boolean;
  catalogRevision?: string;
  catalogQuery?: SessionCatalogQuery;
  discoveryWarnings?: string[];
  discoveryDiagnostics?: { ecosystemId: string; code: string }[];
  discoveryPending?: boolean;
  discoveryRefreshed?: boolean;
  sessions: SessionMetadata[];
  nextCursor?: string | null;
  hasMore: boolean;
  total?: number;
}

export interface CreateSessionRequest extends SessionScope {
  workspacePath?: string;
  workspaceId?: string;
  title?: string;
  modelId?: string;
  mode?: string;
  sessionId?: string;
  reasoningPreset?: string;
  projectWorkspacePath?: string;
}
export interface SessionBranchResult { sessionId: string; sessionName: string; agentType: string }
export interface CreatedSession extends SessionBranchResult, SessionScope {
  modelId?: string; projectWorkspacePath?: string;
}

export interface SessionInteractionSnapshot {
  sessionId: string;
  permissions?: { revision: number; requests: Record<string, unknown>[] };
  userQuestions?: { revision: number; questions: Record<string, unknown>[] };
}

export interface JournalEventRecord {
  eventName: string;
  payload: Record<string, unknown>;
  cursor?: number;
  timestampMs?: number;
}

export interface SessionBackfillDeltaResult {
  kind: 'delta';
  streamId: string;
  cursor: number;
  events: JournalEventRecord[];
  interactionSnapshot?: SessionInteractionSnapshot | null;
}

export interface SessionBackfillSnapshotRequiredResult {
  kind: 'snapshotRequired';
  streamId?: string;
  cursor?: number;
  reason?: string;
}

export type SessionEventBackfillResult =
  | SessionBackfillDeltaResult
  | SessionBackfillSnapshotRequiredResult;

export interface SessionEventBackfillRequest {
  sessionId: string;
  streamId: string;
  cursor: number;
}

export interface SessionTurnCatalog {
  schemaVersion: number; sessionId: string; revision: string; totalTurnCount: number; complete: boolean;
  entries: { ordinal: number; storageTurnIndex: number; turnId: string; preview: string; previewTruncated: boolean; timestamp: number; status: string }[];
}
export interface TurnWindowRequest extends SessionScope {
  sessionId: string; targetStorageTurnIndex: number; before?: number; after?: number; expectedCatalogRevision?: string;
}
export type SessionTurnWindow =
  | { status: 'ready'; turnCatalog: SessionTurnCatalog; catalogRevision: string; compactionCount: number; totalTurnCount: number;
      startOrdinal: number; endOrdinalExclusive: number; targetTurnId: string; turns: Record<string, unknown>[] }
  | { status: 'stale' | 'not-found'; catalog: SessionTurnCatalog };
export interface RuntimeEventSnapshot {
  sessionId: string; streamId: string; cursor: number; activeTurnId: string | null; events: JournalEventRecord[];
}
export interface RestoredSessionView {
  runtimeEventSnapshot?: RuntimeEventSnapshot | null;
  turnCatalog?: SessionTurnCatalog;
  isPartial?: boolean;
  loadedTurnCount?: number;
  totalTurnCount?: number;
  currentContextUsage?: Record<string, unknown> | null;
  contextRestoreState?: string;
  executionProjection?: string | null;
  sessionId: string;
  metadata?: SessionMetadata;
  streamId?: string;
  cursor?: number;
  turns: Array<Record<string, unknown>>;
  interactionSnapshot?: SessionInteractionSnapshot | null;
}

export interface SessionSearchHit {
  sessionId: string;
  title: string;
  snippet: string;
  kind?: 'session' | 'message';
  matchedField?: 'title' | 'tags' | 'user_message' | 'assistant_message';
  archived?: boolean;
  turnIndex?: number;
  turnId?: string;
  score?: number;
  updatedAt?: number;
}
