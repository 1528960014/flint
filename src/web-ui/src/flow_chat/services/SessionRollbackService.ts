import { hostQueueSupported, hostDialogQueue } from './hostDialogQueue';
import { agentAPI } from '@/infrastructure/api';
import { globalEventBus } from '@/infrastructure/event-bus';
import { createLogger } from '@/shared/utils/logger';
import { flowChatStore } from '../store/FlowChatStore';
import { getActiveSurfaceScope, isLocalSurface, type SurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { isOutcomeUnknownError } from '@/infrastructure/api/errors/TauriCommandError';
import { i18nService } from '@/infrastructure/i18n';
import { finishSubmittedMessagePreview } from './submittedMessagePresentation';
import {
  assertSessionMutationLease,
  completeSessionMutationReconciliation,
  endSessionMutation,
  markSessionTurnsRetired,
  requireSessionMutationReconciliation,
  tryBeginSessionMutation,
  type SessionMutationLease,
  type SessionMutationKind,
} from '../store/sessionMutationStore';
import {
  isHostIssuedTurnCatalogRevision,
  resolveMaterializedSessionTurnIdentity,
  resolveStorageTurnIndex,
  resolveTurnOrdinal,
} from '../utils/flowChatTurnIdentity';
import type { Session, SessionHistoryViewState } from '../types/flow-chat';
import type { SessionTurnCatalog } from '@/shared/types/session-history';
import { pendingQueueManager } from './flow-chat-manager/PendingQueueModule';
import { resolveSessionDriverId } from '../session-drivers/resolve';
import { SessionExecutionState, stateMachineManager } from '../state-machine';

const log = createLogger('SessionRollbackService');

export interface RollbackSessionToTurnRequest {
  sessionId: string;
  targetTurnId: string;
  kind: SessionMutationKind;
  lease?: SessionMutationLease;
}

export interface RollbackSessionToTurnResult {
  restoredFiles: string[];
  fromTurnIndex: number;
  composerText?: string;
}

async function reloadAuthoritativeSession(sessionId: string, scope: SurfaceScope): Promise<void> {
  await flowChatStore.loadSessionHistory(sessionId, {
    deferFullHistoryUntilActive: true,
  });
  scope.assertCurrent('finish rollback history reload');
  completeSessionMutationReconciliation(sessionId);
}

/**
 * The rollback request may or may not have run on the host. The session was
 * reloaded from its authoritative record; its current history is the outcome.
 */
export class RollbackOutcomeUnknownError extends Error {
  readonly outcomeUnknown = true;
  constructor(readonly reloaded: boolean, readonly cause?: unknown) {
    super(i18nService.t(reloaded
      ? 'flow-chat:message.rollbackOutcomeUnknown'
      : 'flow-chat:message.rollbackOutcomeUnknownNotReloaded'));
    this.name = 'RollbackOutcomeUnknownError';
  }
}

async function reconcileUnknownRollback(
  sessionId: string,
  scope: SurfaceScope,
  lease: SessionMutationLease,
  cause: unknown,
): Promise<never> {
  log.warn('Rollback reply was lost; reloading the session from its host', { sessionId });
  // Nothing may be submitted against a history whose shape is unknown.
  requireSessionMutationReconciliation(lease, 'Rollback outcome is unknown');
  let reloaded = false;
  try {
    // A device surface renders a host replica that a history load reuses, and
    // the host stream sends no tombstones for turns a rollback removed. Resync
    // into a fresh replica so a rollback that did run is reflected.
    if (!isLocalSurface(scope.surfaceId)) {
      await flowChatStore.resyncRelaySessionFromHost(sessionId);
      scope.assertCurrent('reload session after unknown rollback');
    }
    await reloadAuthoritativeSession(sessionId, scope);
    reloaded = true;
  } catch (error) {
    log.warn('Failed to reload the session after an unknown rollback outcome', { sessionId, error });
  }
  throw new RollbackOutcomeUnknownError(reloaded, cause);
}

function refreshFiles(paths: string[]): void {
  globalEventBus.emit('file-tree:refresh');
  paths.forEach(filePath => globalEventBus.emit('editor:file-changed', { filePath }));
}

function assertSessionIdleForHistoryMutation(sessionId: string): void {
  if (stateMachineManager.getCurrentState(sessionId) !== SessionExecutionState.IDLE) {
    throw new Error('Wait until the Session is idle before changing its history');
  }
  if (pendingQueueManager.list(sessionId).length > 0) {
    throw new Error('Clear the pending message queue before changing Session history');
  }
}

function rollbackCatalogRevision(
  sessionId: string,
  turnId: string,
  storageIndex: number | undefined,
  catalogs: Array<SessionTurnCatalog | null | undefined>,
): string | undefined {
  // Local replica revisions are not host tokens. But a known host revision
  // must never be dropped just because the live tail no longer matches it.
  const catalog = catalogs.find(c => c?.sessionId === sessionId
    && isHostIssuedTurnCatalogRevision(c.revision));
  if (!catalog) return undefined;
  if (storageIndex !== undefined && catalog.entries.some(e =>
    (e.turnId === turnId && e.storageTurnIndex !== storageIndex)
    || (e.storageTurnIndex === storageIndex && e.turnId !== undefined && e.turnId !== turnId))) {
    throw new Error('Rollback target conflicts with the session catalog; reload its history');
  }
  return catalog.revision;
}

function projectedRollbackTurnIds(
  session: Session,
  historyView: SessionHistoryViewState | undefined,
  targetTurnId: string,
  boundaryStorageTurnIndex: number | undefined,
): Set<string> {
  const ids = new Set([targetTurnId]);
  if (boundaryStorageTurnIndex === undefined) return ids;
  for (const turn of [
    ...session.dialogTurns,
    ...(historyView?.loadedRanges.flatMap(range => range.turns) ?? []),
  ]) {
    const index = resolveStorageTurnIndex(session, turn);
    if (index !== undefined && index >= boundaryStorageTurnIndex) ids.add(turn.id);
  }
  for (const catalog of [session.turnCatalog, historyView?.catalog]) {
    if (catalog?.sessionId !== session.sessionId) continue;
    for (const entry of catalog.entries) {
      if (entry.turnId && entry.storageTurnIndex >= boundaryStorageTurnIndex) ids.add(entry.turnId);
    }
  }
  return ids;
}

export async function rollbackSessionToTurn(
  request: RollbackSessionToTurnRequest,
): Promise<RollbackSessionToTurnResult> {
  const scope = getActiveSurfaceScope();
  if (resolveSessionDriverId(request.sessionId, flowChatStore.getState().sessions.get(request.sessionId)) === 'dispatch') {
    throw new Error('History rollback is unavailable for a detached remote session.');
  }
  if (hostQueueSupported(request.sessionId)) {
    const queue = await hostDialogQueue(request.sessionId).refresh();
    scope.assertCurrent('check rollback queue');
    if (queue.items.length) throw new Error('Clear the host message queue before changing Session history');
  }
  const lease = request.lease
    ?? tryBeginSessionMutation(request.sessionId, request.kind, request.targetTurnId);
  if (!lease) {
    throw new Error('Another Session history mutation is already in progress');
  }
  if (request.lease) {
    if (
      lease.sessionId !== request.sessionId
      || lease.kind !== request.kind
      || lease.targetTurnId !== request.targetTurnId
    ) {
      throw new Error('Session history mutation lease does not match the rollback request');
    }
    assertSessionMutationLease(lease);
  }
  const releaseLease = request.lease === undefined;

  try {
    assertSessionIdleForHistoryMutation(request.sessionId);
    const session = flowChatStore.getState().sessions.get(request.sessionId);
    if (!session) {
      throw new Error(`Session does not exist: ${request.sessionId}`);
    }
    const historyView = flowChatStore.getSessionHistoryViewState(request.sessionId);
    const target = resolveMaterializedSessionTurnIdentity(
      session,
      historyView,
      request.targetTurnId,
    );
    if (!target || !request.targetTurnId.trim()) {
      throw new Error('Rollback target is no longer available');
    }
    const expectedStorageTurnIndex = target.storageTurnIndex;
    if (expectedStorageTurnIndex !== undefined
      && (!Number.isSafeInteger(expectedStorageTurnIndex) || expectedStorageTurnIndex < 0)) {
      throw new Error('Invalid rollback target storage index');
    }
    const expectedCatalogRevision = rollbackCatalogRevision(
      session.sessionId, request.targetTurnId, expectedStorageTurnIndex,
      [target.catalog, session.turnCatalog, historyView?.catalog],
    );
    // A window offset is not a global ordinal. Only infer from the live tail
    // when the projection tells us where that tail starts.
    const fromTurnIndex = target.ordinal ?? (
      !session.isPartial || (session.totalTurnCount !== undefined
        && session.totalTurnCount >= session.dialogTurns.length)
        ? resolveTurnOrdinal(session, request.targetTurnId)
        : undefined
    );
    if (fromTurnIndex === undefined || !Number.isSafeInteger(fromTurnIndex) || fromTurnIndex < 0) {
      throw new Error('Rollback target position is unavailable; reload its history');
    }
    // Capture identities before the RPC. Older peers omit retiredTurnIds or
    // report only active/queued Turns; a completed targeted rollback still
    // confirms that this already-observed suffix is no longer visible.
    // Do not collect by storage index after the await: an edit may reuse it.
    const retiredTurnIds = projectedRollbackTurnIds(
      session, historyView, request.targetTurnId, expectedStorageTurnIndex,
    );

    const workspaceId = session.workspaceId ?? session.config.workspaceId;
    if (!workspaceId) throw new Error('Session workspace ID is unavailable; reload the workspace catalog');
    let outcome: Awaited<ReturnType<typeof agentAPI.rollbackSessionToTurn>>;
    try {
      outcome = await agentAPI.rollbackSessionToTurn({
        workspaceId,
        sessionId: request.sessionId,
        targetTurnId: request.targetTurnId,
        expectedStorageTurnIndex,
        expectedCatalogRevision,
      });
    } catch (error) {
      if (!isOutcomeUnknownError(error) || !scope.isCurrent()) throw error;
      return await reconcileUnknownRollback(request.sessionId, scope, lease, error);
    }
    scope.assertCurrent('apply session rollback');
    if (outcome.status === 'recovery_required') {
      refreshFiles(outcome.affectedFiles);
      requireSessionMutationReconciliation(lease, outcome.reason);
      await reloadAuthoritativeSession(request.sessionId, scope);
      throw new Error(`Rollback requires recovery: ${outcome.reason}`);
    }

    // A contradictory receipt cannot authorize retiring projected turns.
    // Older hosts may omit the boundary/target fields altogether.
    if ((outcome.sessionId !== undefined && outcome.sessionId !== request.sessionId)
      || (outcome.targetTurnId !== undefined && outcome.targetTurnId !== request.targetTurnId)
      || (expectedStorageTurnIndex !== undefined && outcome.boundaryStorageTurnIndex !== undefined
        && outcome.boundaryStorageTurnIndex !== expectedStorageTurnIndex)) {
      return await reconcileUnknownRollback(request.sessionId, scope, lease, 'Rollback receipt boundary mismatch');
    }
    outcome.retiredTurnIds.forEach(turnId => retiredTurnIds.add(turnId));
    markSessionTurnsRetired(request.sessionId, retiredTurnIds);
    // A device surface renders a host replica that reloading does not rewrite.
    flowChatStore.retireRelaySessionTurns(request.sessionId, [...retiredTurnIds]);
    // A send preview renders whenever its Turn is absent; never let a retired
    // Turn's preview stand in for it.
    retiredTurnIds.forEach(turnId => (
      finishSubmittedMessagePreview(scope, request.sessionId, turnId)
    ));
    refreshFiles(outcome.restoredFiles);
    try {
      await reloadAuthoritativeSession(request.sessionId, scope);
    } catch (error) {
      if (scope.isCurrent()) {
        requireSessionMutationReconciliation(
          lease,
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    }
    return {
      restoredFiles: outcome.restoredFiles,
      fromTurnIndex,
      composerText: outcome.composer.kind === 'replace' ? outcome.composer.text : undefined,
    };
  } catch (error) {
    log.error('Session rollback failed', {
      sessionId: request.sessionId,
      targetTurnId: request.targetTurnId,
      error,
    });
    throw error;
  } finally {
    if (releaseLease) {
      endSessionMutation(lease);
    }
  }
}
