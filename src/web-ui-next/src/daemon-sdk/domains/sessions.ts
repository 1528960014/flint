import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type {
  CreateSessionRequest,
  RestoredSessionView,
  SessionEventBackfillRequest,
  SessionEventBackfillResult,
  SessionLifecycleState,
  SessionListPage,
  SessionMetadata,
  SessionSearchHit,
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
  switch (key) {
    case 'idle':
    case 'ready':
      return 'idle';
    case 'running':
    case 'processing':
    case 'active':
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
    mode: typeof rec.mode === 'string' ? rec.mode : undefined,
    parentSessionId: typeof rec.parentSessionId === 'string' ? rec.parentSessionId : undefined,
  };
}

export function createSessionsDomain(rpc: DaemonRpcClient = daemonRpc) {
  return {
    async create(request: CreateSessionRequest): Promise<SessionMetadata> {
      const payload = {
        ...request,
        ...(request.title ? { sessionName: request.title } : {}),
        ...(request.mode ? { agentType: request.mode } : {}),
        ...(request.modelId ? { config: { modelName: request.modelId } } : {}),
      };
      const raw = await rpc.invoke<unknown>(
        'create_session',
        { request: payload },
        { timeoutTier: 'standard', idempotent: false },
      );
      return normalizeSessionMetadata(raw);
    },
    async list(workspacePath?: string, signal?: AbortSignal): Promise<SessionMetadata[]> {
      const raw = await rpc.invoke<unknown[]>(
        'list_sessions',
        workspacePath ? { workspacePath } : undefined,
        { timeoutTier: 'standard', idempotent: true, signal },
      );
      return Array.isArray(raw) ? raw.map(normalizeSessionMetadata) : [];
    },
    async listPersistedPage(
      params: { workspacePath?: string; cursor?: string; limit?: number },
      signal?: AbortSignal,
    ): Promise<SessionListPage> {
      const raw = await rpc.invoke<Record<string, unknown>>('list_persisted_sessions_page', params, {
        timeoutTier: 'standard',
        idempotent: true,
        signal,
      });
      const rawSessions = Array.isArray(raw?.sessions) ? raw.sessions : [];
      return {
        sessions: rawSessions.map(normalizeSessionMetadata),
        nextCursor: typeof raw?.nextCursor === 'string' ? raw.nextCursor : null,
        hasMore: Boolean(raw?.hasMore),
        total:
          typeof raw?.total === 'number'
            ? raw.total
            : typeof raw?.totalTopLevelCount === 'number'
              ? raw.totalTopLevelCount
              : undefined,
      };
    },
    async loadMetadata(sessionId: string, signal?: AbortSignal): Promise<SessionMetadata> {
      const raw = await rpc.invoke<unknown>(
        'load_persisted_session_metadata',
        { sessionId },
        { timeoutTier: 'fast', idempotent: true, signal },
      );
      return normalizeSessionMetadata(raw);
    },
    async restoreView(
      sessionId: string,
      signal?: AbortSignal,
      workspacePath?: string,
    ): Promise<RestoredSessionView> {
      const raw = await rpc.invoke<Record<string, unknown>>(
        'restore_session_view',
        { sessionId, ...(workspacePath ? { workspacePath } : {}) },
        { timeoutTier: 'standard', idempotent: true, signal },
      );
      const runtimeSnap =
        raw?.runtimeEventSnapshot && typeof raw.runtimeEventSnapshot === 'object'
          ? (raw.runtimeEventSnapshot as Record<string, unknown>)
          : null;
      return {
        sessionId: typeof raw?.sessionId === 'string' ? raw.sessionId : sessionId,
        metadata: raw?.session ? normalizeSessionMetadata(raw.session) : undefined,
        streamId:
          typeof raw?.streamId === 'string'
            ? raw.streamId
            : typeof runtimeSnap?.streamId === 'string'
              ? runtimeSnap.streamId
              : undefined,
        cursor:
          typeof raw?.cursor === 'number'
            ? raw.cursor
            : typeof runtimeSnap?.cursor === 'number'
              ? runtimeSnap.cursor
              : undefined,
        turns: Array.isArray(raw?.turns) ? (raw.turns as Array<Record<string, unknown>>) : [],
        interactionSnapshot:
          raw?.interactionSnapshot && typeof raw.interactionSnapshot === 'object'
            ? (raw.interactionSnapshot as RestoredSessionView['interactionSnapshot'])
            : null,
      };
    },
    loadTurnWindow(
      params: { sessionId: string; beforeTurnId?: string; limit?: number },
      signal?: AbortSignal,
    ): Promise<Record<string, unknown>> {
      return rpc.invoke<Record<string, unknown>>('load_session_turn_window', params, {
        timeoutTier: 'standard',
        idempotent: true,
        signal,
      });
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
    updateTitle(
      sessionId: string,
      title: string,
      scope?: { workspacePath?: string; workspaceId?: string },
    ): Promise<void> {
      return rpc.invoke<void>(
        'update_session_title',
        {
          sessionId,
          title,
          ...(scope?.workspacePath ? { workspacePath: scope.workspacePath } : {}),
          ...(scope?.workspaceId ? { workspaceId: scope.workspaceId } : {}),
        },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    generateTitle(sessionId: string): Promise<{ title: string }> {
      return rpc.invoke<{ title: string }>(
        'generate_session_title',
        { sessionId },
        { timeoutTier: 'heavy', idempotent: false },
      );
    },
    fork(sessionId: string, turnId?: string): Promise<SessionMetadata> {
      return rpc.invoke<SessionMetadata>(
        'fork_session',
        { sessionId, ...(turnId ? { turnId } : {}) },
        { timeoutTier: 'standard', idempotent: false },
      );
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
    async listArchived(workspacePath?: string, signal?: AbortSignal): Promise<SessionMetadata[]> {
      const raw = await rpc.invoke<unknown[]>(
        'list_archived_sessions',
        workspacePath ? { workspacePath } : undefined,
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
      options?: { workspacePath?: string; limit?: number },
      signal?: AbortSignal,
    ): Promise<SessionSearchHit[]> {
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
      return rawHits
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map(hit => ({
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
    },
  };
}

export const sessionsDomain = createSessionsDomain();
