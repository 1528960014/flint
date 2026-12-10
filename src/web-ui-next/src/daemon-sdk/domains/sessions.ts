import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type {
  CreateSessionRequest,
  RestoredSessionView,
  SessionEventBackfillRequest,
  SessionEventBackfillResult,
  SessionLifecycleState,
  SessionListPage,
  SessionMetadata,
  SessionSearchHit, SessionPageRequest, SessionScope, CreatedSession, SessionBranchResult, TurnWindowRequest, SessionTurnWindow,
} from '../types/session';

function normalizeTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Auto-normalize Unix epoch seconds (< 1e12) to milliseconds.
    return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : raw;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function normalizeSessionLifecycleState(raw: unknown): SessionLifecycleState | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (key.startsWith('processing_{')) return 'running';
  switch (key) {
    case 'idle':
    case 'active':
    case 'completed':
    case 'ready':
      return 'idle';
    case 'running':
    case 'processing':
      return 'running';
    case 'streaming':
      return 'streaming';
    case 'waiting_approval':
    case 'waitingapproval':
    case 'waiting_for_approval':
      return 'waiting_approval';
    case 'waiting_question':
    case 'waitingquestion':
    case 'waiting_for_question':
      return 'waiting_question';
    case 'error':
    case 'failed':
      return 'error';
    case 'archived':
      return 'archived';
    default:
      return undefined;
  }
}

function normalizeSessionMetadata(raw: unknown): SessionMetadata {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const createdAt =
    normalizeTimestampMs(rec.createdAt ?? rec.createdAtMs ?? rec.created_at ?? rec.created_at_ms) ??
    Date.now();
  const updatedAt =
    normalizeTimestampMs(
      rec.updatedAt ??
        rec.updatedAtMs ??
        rec.lastActiveAt ??
        rec.last_active_at ??
        rec.updated_at,
    ) ?? createdAt;
  const state = normalizeSessionLifecycleState(rec.state ?? rec.status);
  const relationship = rec.relationship as Record<string, unknown> | null | undefined;
  const parent = relationship?.parentSessionId ?? rec.parentSessionId ?? rec.parent_session_id;
  const relationshipKind = relationship?.kind ?? rec.relationshipKind ?? rec.relationship_kind;
  const subagent = (value: unknown) => typeof value === 'string' && /^sub[_-]?agent$/i.test(value);
  const navigationHidden = rec.hidden === true || rec.isHidden === true || rec.isSubagent === true ||
    rec.visibility === 'hidden' || rec.navigationVisibility === 'hidden' || relationship?.visibility === 'hidden' ||
    subagent(rec.sessionKind) || subagent(relationshipKind);

  return {
    sessionId: typeof rec.sessionId === 'string' ? rec.sessionId : String(rec.id ?? ''),
    workspacePath: typeof rec.workspacePath === 'string' ? rec.workspacePath : undefined,
    workspaceId: typeof rec.workspaceId === 'string' ? rec.workspaceId : undefined,
    title:
      typeof rec.title === 'string' && rec.title.trim()
        ? rec.title
        : typeof rec.sessionName === 'string' && rec.sessionName.trim()
          ? rec.sessionName
          : '未命名会话',
    createdAt,
    updatedAt,
    turnCount: typeof rec.turnCount === 'number' ? rec.turnCount : undefined,
    pinned: typeof rec.pinned === 'boolean' ? rec.pinned : undefined,
    archived: typeof rec.archived === 'boolean' ? rec.archived : state === 'archived',
    state,
    modelId:
      typeof rec.modelId === 'string'
        ? rec.modelId
        : typeof rec.modelName === 'string'
          ? rec.modelName
          : undefined,
    mode: typeof rec.agentType === 'string' ? rec.agentType : undefined,
    parentSessionId: typeof parent === 'string' ? parent : undefined,
    relationshipKind: typeof relationshipKind === 'string' ? relationshipKind : undefined,
    messageCount: typeof rec.messageCount === 'number' ? rec.messageCount : undefined,
    navigationHidden,
  };
}

export function createSessionsDomain(rpc: DaemonRpcClient = daemonRpc) {
  return {
    create(request: CreateSessionRequest): Promise<CreatedSession> {
      const { title: sessionName, mode: agentType, modelId: modelName, reasoningPreset, ...scope } = request;
      return rpc.invoke('create_session', { request: { ...scope, sessionName, agentType, config: { modelName, reasoningPreset } } },
        { timeoutTier: 'standard', idempotent: false });
    },
    async list(scope?: string | SessionScope, signal?: AbortSignal): Promise<SessionMetadata[]> {
      const request = typeof scope === 'string' ? { workspacePath: scope } : scope;
      const raw = await rpc.invoke<unknown>('list_sessions', request && { request }, {
        timeoutTier: 'standard', idempotent: true, signal,
      });
      if (!Array.isArray(raw)) throw new Error('Invalid session catalog');
      return raw.map(row => {
        const session = normalizeSessionMetadata(row);
        if (!session.sessionId.trim()) throw new Error('Invalid session identity');
        return session;
      });
    },
    async listPersisted(scope: SessionScope, signal?: AbortSignal): Promise<SessionMetadata[]> {
      const rows = await rpc.invoke<unknown[]>('list_persisted_sessions', { request: scope }, { timeoutTier: 'standard', idempotent: true, signal });
      return rows.map(normalizeSessionMetadata);
    },
    async listPersistedPage(
      params: SessionPageRequest,
      signal?: AbortSignal,
    ): Promise<SessionListPage> {
      const raw = await rpc.invoke<SessionListPage>('list_persisted_sessions_page', { request: params }, {
        timeoutTier: 'standard',
        idempotent: true,
        signal,
      });
      return { ...raw, sessions: raw.sessions.map(normalizeSessionMetadata), total: raw.totalTopLevelCount, nextCursor: raw.nextCursor ?? null };
    },
    async loadMetadata(sessionId: string, signal?: AbortSignal, scope?: SessionScope): Promise<SessionMetadata | null> {
      const raw = await rpc.invoke<unknown>(
        'load_persisted_session_metadata',
        { sessionId, ...scope },
        { timeoutTier: 'fast', idempotent: true, signal },
      );
      return raw == null ? null : normalizeSessionMetadata(raw);
    },
    async restoreView(
      sessionId: string,
      signal?: AbortSignal,
      scope?: string | SessionScope, tailTurnCount?: number,
    ): Promise<RestoredSessionView> {
      const raw = await rpc.invoke<RestoredSessionView & { session: unknown }>(
        'restore_session_view', { request: { sessionId, ...(typeof scope === 'string' ? { workspacePath: scope } : scope), tailTurnCount } },
        { timeoutTier: 'standard', idempotent: true, signal });
      return { ...raw, sessionId, metadata: normalizeSessionMetadata(raw.session), streamId: raw.runtimeEventSnapshot?.streamId,
        cursor: raw.runtimeEventSnapshot?.cursor };
    },
    loadTurnWindow(params: TurnWindowRequest, signal?: AbortSignal): Promise<SessionTurnWindow> {
      return rpc.invoke('load_session_turn_window', { request: params }, { timeoutTier: 'standard', idempotent: true, signal });
    },
    loadEventBackfill(
      request: SessionEventBackfillRequest,
      signal?: AbortSignal,
    ): Promise<SessionEventBackfillResult> {
      return rpc.invoke<SessionEventBackfillResult>(
        'load_session_event_backfill',
        { request },
        { timeoutTier: 'standard', idempotent: true, signal },
      );
    },
    updateTitle(sessionId: string, title: string, scope?: SessionScope): Promise<string> {
      return rpc.invoke('update_session_title', { sessionId, title, ...scope }, { timeoutTier: 'standard', idempotent: false });
    },
    generateTitle(sessionId: string, userMessage: string, options?: SessionScope & { maxLength?: number }): Promise<string> {
      return rpc.invoke('generate_session_title', { sessionId, userMessage, ...options }, { timeoutTier: 'heavy', idempotent: false });
    },
    fork(sourceSessionId: string, sourceTurnId: string, scope?: SessionScope): Promise<SessionBranchResult> {
      return rpc.invoke('fork_session', { request: { sourceSessionId, sourceTurnId, ...scope } }, { timeoutTier: 'standard', idempotent: false });
    },
    archive(
      sessionId: string,
      scope?: { workspacePath?: string; workspaceId?: string },
    ): Promise<void> {
      return rpc.invoke<void>(
        'archive_session',
        {
          sessionId,
          ...(scope?.workspacePath ? { workspacePath: scope.workspacePath } : {}),
          ...(scope?.workspaceId ? { workspaceId: scope.workspaceId } : {}),
        },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    unarchive(
      sessionId: string,
      scope?: { workspacePath?: string; workspaceId?: string },
    ): Promise<void> {
      return rpc.invoke<void>(
        'unarchive_session',
        {
          sessionId,
          ...(scope?.workspacePath ? { workspacePath: scope.workspacePath } : {}),
          ...(scope?.workspaceId ? { workspaceId: scope.workspaceId } : {}),
        },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    async listArchived(scope?: string | SessionScope, signal?: AbortSignal): Promise<SessionMetadata[]> {
      const raw = await rpc.invoke<unknown[]>(
        'list_archived_sessions',
        typeof scope === 'string' ? { workspacePath: scope } : scope && { ...scope },
        { timeoutTier: 'standard', idempotent: true, signal },
      );
      return Array.isArray(raw) ? raw.map(normalizeSessionMetadata) : [];
    },
    delete(
      sessionId: string,
      scope?: { workspacePath?: string; workspaceId?: string },
    ): Promise<void> {
      return rpc.invoke<void>(
        'delete_session',
        {
          sessionId,
          ...(scope?.workspacePath ? { workspacePath: scope.workspacePath } : {}),
          ...(scope?.workspaceId ? { workspaceId: scope.workspaceId } : {}),
        },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    async searchContent(
      query: string,
      options?: SessionScope & { limit?: number; includeArchived?: boolean },
      signal?: AbortSignal,
    ): Promise<{ hits: SessionSearchHit[]; truncated: boolean }> {
      const raw = await rpc.invoke<unknown>(
        'search_session_content',
        { query, ...options },
        { timeoutTier: 'standard', idempotent: true, signal },
      );
      const rawHits = Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object' && Array.isArray((raw as { hits?: unknown }).hits)
          ? ((raw as { hits: unknown[] }).hits ?? [])
          : [];
      const hits: SessionSearchHit[] = rawHits
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map(hit => ({
          ...hit,
          sessionId: typeof hit.sessionId === 'string' ? hit.sessionId : String(hit.session_id ?? ''),
          title:
            typeof hit.title === 'string'
              ? hit.title
              : typeof hit.sessionTitle === 'string'
                ? hit.sessionTitle
                : String(hit.session_title ?? '未命名会话'),
          snippet: typeof hit.snippet === 'string' ? hit.snippet : '',
          turnId:
            typeof hit.turnId === 'string'
              ? hit.turnId
              : typeof hit.turn_id === 'string'
                ? hit.turn_id
                : undefined,
          score: typeof hit.score === 'number' ? hit.score : undefined,
          updatedAt:
            typeof hit.updatedAt === 'number'
              ? hit.updatedAt
              : typeof hit.updatedAtMs === 'number'
                ? hit.updatedAtMs
                : undefined,
        }))
        .filter(item => item.sessionId.length > 0);
      return { hits, truncated: (raw as { truncated?: boolean })?.truncated === true };
    },
  };
}

export const sessionsDomain = createSessionsDomain();
