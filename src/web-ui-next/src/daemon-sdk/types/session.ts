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
  pinned?: boolean;
  archived?: boolean;
  state?: SessionLifecycleState;
  modelId?: string;
  mode?: string;
  parentSessionId?: string;
}

export interface SessionListPage {
  sessions: SessionMetadata[];
  nextCursor?: string | null;
  hasMore: boolean;
  total?: number;
}

export interface CreateSessionRequest {
  workspacePath?: string;
  workspaceId?: string;
  title?: string;
  modelId?: string;
  mode?: string;
  assistantId?: string;
}

export interface SessionInteractionSnapshot {
  sessionId: string;
  pendingPermissions?: Array<Record<string, unknown>>;
  pendingQuestions?: Array<Record<string, unknown>>;
  queue?: Array<Record<string, unknown>>;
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

export interface RestoredSessionView {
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
  turnId?: string;
  score?: number;
  updatedAt?: number;
}
