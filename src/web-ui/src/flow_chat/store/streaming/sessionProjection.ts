/**
 * Session projection from persisted metadata and host records.
 *
 * Pure module: builds the pre-history Session shell from backend metadata,
 * reconciles restored token usage, derives remote scope, and constructs the
 * per-device-surface state container. Extracted from FlowChatStore
 * (Milestone 3A); the store keeps container *ownership*, this module keeps
 * container *construction* and record shaping.
 */

import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import { resolveSessionDriverId } from '../../session-drivers/resolve';
import { dispatchJobStore } from '@/features/dispatch/dispatchJobStore';
import { normalizeRemoteSessionScope } from '@/shared/utils/remoteSessionScope';
import { deriveContextUsageFromTurns } from '../../utils/tokenUsageDisplay';
import { isAcpAgentType } from '../../utils/acpSession';
import {
  externalHistoryFromMetadata,
} from '../../utils/externalHistory';
import {
  deriveLastFinishedAtFromMetadata,
  deriveSessionRelationshipFromMetadata,
} from '../../utils/sessionMetadata';
import { deriveSessionTitleStateFromMetadata } from '../../utils/sessionTitle';
import { resolveRestoredAgentType } from './historyWindows';
import { createLogger } from '@/shared/utils/logger';

const log = createLogger('FlowChatStore.sessionProjection');
import type {
  DialogTurn,
  Session,
  SessionConfig,
  TokenUsage,
} from '../../types/flow-chat';
import type {
  SessionContextUsage,
  SessionLastTurn,
  SessionMetadata,
} from '@/shared/types/session-history';
import type { DeviceSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import type { SurfaceStateContainer } from '../storeTypes';
import type { WorkspaceInfo } from '@/shared/types';

/** Placeholder until promotion reads the device's model configuration. */
export function legacySessionWorkspaceCandidates(): WorkspaceInfo[] {
  const state = workspaceManager.getState();
  return [...state.openedWorkspaces.values(), ...(state.recentWorkspaces ?? [])];
}

export function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
  }
  return undefined;
}

export function persistedCurrentContextUsageValue(
  metadata: { currentContextUsage?: SessionContextUsage },
): unknown {
  return metadata.currentContextUsage;
}

export function deriveRestoredCurrentTokenUsage(value: unknown): TokenUsage | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const inputTokens = record.inputTokens;
  if (typeof inputTokens !== 'number' || !Number.isFinite(inputTokens) || inputTokens <= 0) {
    return undefined;
  }
  const totalTokens = record.totalTokens;
  const turnId = typeof record.turnId === 'string' && record.turnId.trim()
    ? record.turnId.trim()
    : undefined;
  const source = record.source === 'model_request' || record.source === 'context_compression'
    ? record.source
    : undefined;
  const outputTokens = record.outputTokens;
  const timestamp = record.timestamp;
  if (
    !turnId
    || !source
    || typeof totalTokens !== 'number'
    || !Number.isFinite(totalTokens)
    || totalTokens < 0
    || (
      outputTokens !== undefined
      && (
        typeof outputTokens !== 'number'
        || !Number.isFinite(outputTokens)
        || outputTokens < 0
      )
    )
    || typeof timestamp !== 'number'
    || !Number.isFinite(timestamp)
  ) {
    return undefined;
  }
  return {
    inputTokens,
    ...(record.estimated === true ? { estimated: true } : {}),
    ...(typeof record.maxContextTokens === 'number' && record.maxContextTokens > 0 ? { maxContextTokens: record.maxContextTokens } : {}),
    outputTokens,
    totalTokens,
    timestamp,
    turnId,
    source,
  };
}

export function reconcileHydratedCurrentTokenUsage(
  currentTokenUsage: TokenUsage | undefined,
  dialogTurns: DialogTurn[],
  restoredAgentType: string | undefined,
  sourceVisibilityTurns: DialogTurn[] = dialogTurns,
): TokenUsage | undefined {
  if (isAcpAgentType(restoredAgentType)) {
    return undefined;
  }

  const sourceTurnId = currentTokenUsage?.turnId;
  const retainedUsage = sourceTurnId
    && !sourceVisibilityTurns.some(turn => turn.id === sourceTurnId)
    ? undefined
    : currentTokenUsage;

  return retainedUsage ?? deriveContextUsageFromTurns(dialogTurns);
}

export function reconcileRestoreViewCurrentTokenUsage(
  currentTokenUsage: TokenUsage | undefined,
  authoritativeUsage: SessionContextUsage | null | undefined,
  dialogTurns: DialogTurn[],
  restoredAgentType: string | undefined,
  sourceVisibilityTurns: DialogTurn[] = dialogTurns,
): TokenUsage | undefined {
  if (isAcpAgentType(restoredAgentType)) {
    return undefined;
  }
  const candidateUsage = authoritativeUsage === undefined
    ? currentTokenUsage
    : authoritativeUsage === null
      ? undefined
      : deriveRestoredCurrentTokenUsage(authoritativeUsage);
  return reconcileHydratedCurrentTokenUsage(
    candidateUsage,
    dialogTurns,
    restoredAgentType,
    sourceVisibilityTurns,
  );
}

export function currentTokenUsageAfterSourceRemoval(
  session: Pick<Session, 'currentTokenUsage' | 'isPartial'>,
  dialogTurns: DialogTurn[],
  sourceRemoved: boolean,
): TokenUsage | undefined {
  if (!sourceRemoved) {
    return session.currentTokenUsage;
  }
  return session.isPartial === true
    ? undefined
    : deriveContextUsageFromTurns(dialogTurns);
}


export function persistedSessionRemoteScope(
  metadata: {
    remoteConnectionId?: unknown;
    remoteSshHost?: unknown;
    workspaceHostname?: unknown;
  },
  fallbackRemoteConnectionId?: string,
  fallbackRemoteSshHost?: string,
) {
  const connectionId = firstNonEmptyString(
    metadata.remoteConnectionId,
    fallbackRemoteConnectionId,
  );
  for (const host of [
    metadata.remoteSshHost,
    metadata.workspaceHostname,
    fallbackRemoteSshHost,
  ]) {
    const scope = normalizeRemoteSessionScope(connectionId, host);
    if (scope.remoteSshHost) {
      return scope;
    }
  }
  return normalizeRemoteSessionScope(connectionId);
}

export function dispatchObserverOwnsSession(
  sessionId: string,
  session?: Session,
): boolean {
  return resolveSessionDriverId(sessionId, session) === 'dispatch';
}

export function logPersistedDispatchMetadataOverlap(
  metadata: Record<string, unknown>,
  source: 'metadata-page' | 'metadata-list',
): void {
  const sessionId =
    typeof metadata.sessionId === 'string' ? metadata.sessionId : undefined;
  if (!sessionId) return;

  const dispatchState = dispatchJobStore.getState();
  const observerJobIds = Object.values(dispatchState.jobs)
    .filter(job => job.sessionId === sessionId)
    .map(job => job.jobId);
  const sessionTombstoned = dispatchState.dismissedSessionIds.includes(sessionId);
  const metadataDispatchJobId =
    typeof metadata.dispatchJobId === 'string'
      ? metadata.dispatchJobId
      : typeof metadata.dispatch_job_id === 'string'
        ? metadata.dispatch_job_id
        : undefined;
  if (!sessionTombstoned && observerJobIds.length === 0 && !metadataDispatchJobId) {
    return;
  }

  log.info('Dispatch diagnostic: persisted backend metadata overlaps observer state', {
    source,
    sessionId,
    metadataDispatchJobId,
    observerJobIds,
    sessionTombstoned,
    dismissedSessionCount: dispatchState.dismissedSessionIds.length,
  });
}

export function sameDispatchTargetIdentity(
  left: NonNullable<SessionConfig['dispatchTarget']>,
  right: NonNullable<SessionConfig['dispatchTarget']>,
): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case 'ssh':
      return right.kind === 'ssh' && left.connectionId === right.connectionId;
    case 'device':
      return right.kind === 'device' && left.deviceId === right.deviceId;
    case 'local':
      return right.kind === 'local';
  }
}

export interface BackgroundSessionPage {
  workspaceId: string;
  workspacePath: string;
  remoteConnectionId?: string;
  remoteSshHost?: string;
  sessions: readonly SessionMetadata[];
}

export function createSurfaceStateContainer(surfaceId: DeviceSurfaceId): SurfaceStateContainer {
  return {
    surfaceId,
    state: {
      sessions: new Map(),
      activeSessionId: null,
    },
    sessionHistoryViews: new Map(),
    sessionHistoryTurnAccessTimes: new Map(),
    deferredFullHistoryProjections: new Map(),
    fullHistoryProjectionApplyRequests: new Set(),
    pendingRemoveSessionOptions: new Map(),
    userQuestionSnapshotRevisions: new Map(),
    relayQuestionMailboxes: new Map(),
    relayRecordVersions: new Map(),
    relayMailboxVersions: new Map(),
    relayMailboxReads: new Map(),
    relaySessionRecords: new Map(),
    relayPendingRecordTurns: new Map(),
    relayResyncingSessions: new Set(),
    relaySessionHistory: new Map(),
    seededSessions: new Map(),
  };
}

export const isTerminalRelayTurnStatus = (status: DialogTurn['status']): boolean => (
  status === 'completed' || status === 'cancelled' || status === 'error'
);

/**
 * The FlowChat projection of one persisted session record, before any history
 * is loaded. Shared by metadata pages and background-device seeding so a
 * session looks the same whichever path put it in a surface container.
 */
export function sessionFromPersistedMetadata(metadata: any, context: {
  workspaceId?: string;
  projectWorkspaceId?: string;
  workspacePath: string;
  remoteConnectionId?: string;
  remoteSshHost?: string;
  maxContextTokens: number;
}): Session {
  const { workspaceId, projectWorkspaceId, workspacePath, maxContextTokens } = context;
  const relationship = deriveSessionRelationshipFromMetadata(metadata);
  const lastFinishedAt = deriveLastFinishedAtFromMetadata(metadata);
  const titleState = deriveSessionTitleStateFromMetadata(metadata);
  const hasDynamicDefaultTitle = titleState.titleSource === 'i18n';
  const remoteScope = persistedSessionRemoteScope(metadata, context.remoteConnectionId, context.remoteSshHost);
  const persistedCurrentContextUsage = persistedCurrentContextUsageValue(metadata);
  const restoredAgentType = resolveRestoredAgentType(metadata.agentType);
  const restoredCurrentTokenUsage = isAcpAgentType(restoredAgentType)
    ? undefined
    : deriveRestoredCurrentTokenUsage(persistedCurrentContextUsage);

  return {
    sessionId: metadata.sessionId,
    workspaceId, projectWorkspaceId,
    title: titleState.title,
    titleSource: titleState.titleSource,
    titleI18nKey: titleState.titleI18nKey,
    titleI18nParams: titleState.titleI18nParams,
    titleStatus: hasDynamicDefaultTitle ? undefined : 'generated',
    dialogTurns: [],
    status: 'idle',
    persistedStatus: metadata.status,
    persistedTurnCount: metadata.turnCount,
    importedSource: metadata.customMetadata?.importedFrom,
    externalHistory: externalHistoryFromMetadata(metadata.customMetadata),
    externalBranchOf: metadata.customMetadata?.externalBranchOf,
    config: {
      agentType: restoredAgentType,
      modelName: metadata.modelName,
      workspaceId, projectWorkspaceId,
      workspacePath: metadata.workspacePath || workspacePath,
      projectWorkspacePath: metadata.projectWorkspacePath || workspacePath,
      executionTarget: metadata.executionTarget,
    },
    createdAt: metadata.createdAt,
    lastActiveAt: metadata.lastActiveAt,
    lastFinishedAt,
    error: null,
    isHistorical: true,
    historyState: 'metadata-only',
    todos: (metadata as any).todos || [],
    maxContextTokens,
    currentTokenUsage: restoredCurrentTokenUsage,
    mode: restoredAgentType,
    lastUserDialogMode: metadata.lastUserDialogAgentType,
    lastSubmittedMode: metadata.lastSubmittedAgentType,
    workspacePath: (metadata as any).workspacePath || workspacePath,
    projectWorkspacePath: metadata.projectWorkspacePath || workspacePath,
    remoteConnectionId: remoteScope.remoteConnectionId,
    remoteSshHost: remoteScope.remoteSshHost,
    workspaceHostname: metadata.workspaceHostname,
    parentSessionId: relationship.parentSessionId,
    sessionKind: relationship.sessionKind,
    parentToolCallId: relationship.parentToolCallId,
    subagentType: relationship.subagentType,
    continuationPolicy: relationship.continuationPolicy,
    btwThreads: [],
    btwOrigin: relationship.btwOrigin,
    hasUnreadCompletion: metadata.unreadCompletion,
    unreadCompletionReceipt: persistedUnreadReceipt(metadata),
    needsUserAttention: metadata.needsUserAttention,
    deepReviewRunManifest: metadata.deepReviewRunManifest,
    reviewTargetEvidence: metadata.reviewTargetEvidence,
    isTransient: false,
  };
}

/**
 * A remote-driven placeholder becomes the persisted session: identity, title,
 * binding and mode come from the host's record; the live Turns it already
 * projected stay. Earlier Turns hydrate on open like any unopened session.
 */
export function adoptPersistedMetadataIntoPlaceholder(placeholder: Session, persisted: Session): Session {
  const hasEarlierTurns = (persisted.persistedTurnCount ?? 0) > placeholder.dialogTurns.length;
  return {
    ...persisted,
    dialogTurns: placeholder.dialogTurns,
    status: placeholder.status,
    error: placeholder.error,
    lastFinishedAt: placeholder.lastFinishedAt ?? persisted.lastFinishedAt,
    lastActiveAt: Math.max(placeholder.lastActiveAt ?? 0, persisted.lastActiveAt ?? 0),
    currentTokenUsage: placeholder.currentTokenUsage ?? persisted.currentTokenUsage,
    btwThreads: placeholder.btwThreads ?? persisted.btwThreads,
    isHistorical: placeholder.isHistorical || hasEarlierTurns,
    historyState: placeholder.historyState === 'new' && !hasEarlierTurns
      ? placeholder.historyState
      : persisted.historyState,
    externalPlaceholder: undefined,
  };
}

export const EMPTY_SESSION_MAP: ReadonlyMap<string, Session> = new Map();

/** The host's record of an unread result, as its read receipt must name it. */
export function persistedUnreadReceipt(metadata: any): SessionLastTurn | undefined {
  if (!metadata?.unreadCompletion) return undefined;
  return metadata.customMetadata?.unreadCompletionTarget ?? metadata.lastTurn ?? undefined;
}
/** Placeholder until promotion reads the device's model configuration. */
export const DEFAULT_SEEDED_CONTEXT_TOKENS = 128128;
