import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import type { Session } from '@/flow_chat/types/flow-chat';
import { useSessionStateMachine } from '@/flow_chat/hooks/useSessionStateMachine';
import { SessionExecutionState, stateMachineManager } from '@/flow_chat/state-machine';
import {
  markSessionTurnsRetired,
  useSessionMutationStore,
} from '@/flow_chat/store/sessionMutationStore';
import { resolveSessionRelationship } from '@/flow_chat/utils/sessionMetadata';
import { isLocalWorkspaceSession } from '@/flow_chat/utils/sessionWorkspace';
import { resolveSessionDriverId } from '@/flow_chat/session-drivers/resolve';
import {
  FLOWCHAT_TURNS_ROLLED_BACK_EVENT,
  type FlowChatTurnsRolledBackRequest,
} from '@/flow_chat/events/flowchatNavigation';
import { globalEventBus } from '@/infrastructure/event-bus';
import { useI18n } from '@/infrastructure/i18n';
import { notificationService } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { checkpointApi, CheckpointUnsupportedError } from './checkpointApi';
import {
  EMPTY_CHECKPOINT_SNAPSHOT,
  useCheckpointStore,
} from './useCheckpointStore';
import type {
  CheckpointSnapshot,
  RewindExecutionResult,
  RewindWorkspaceScope,
  TurnCheckpointSummary,
} from './types';

const log = createLogger('useTurnCheckpoint');

export type RewindBlockedReason =
  | 'remote'
  | 'dispatch'
  | 'externalFollow'
  | 'busy'
  | 'sessionBusy';

export interface UseTurnCheckpointOptions {
  sessionId?: string;
  turnId?: string;
  enabled: boolean;
}

export interface UseTurnCheckpointResult {
  visible: boolean;
  canRewind: boolean;
  blockedReason: RewindBlockedReason | null;
  checkpoint: TurnCheckpointSummary | undefined;
  snapshot: CheckpointSnapshot;
  dialogOpen: boolean;
  busy: boolean;
  error: string | null;
  turnsToRemove: number;
  turnOrdinal: number;
  conversationScopeSupported: boolean;
  openDialog: () => void;
  closeDialog: () => void;
  confirmRewind: (workspaceScope: RewindWorkspaceScope) => Promise<void>;
}

interface TurnCheckpointSessionMeta {
  isBtw: boolean;
  isSubagent: boolean;
  isDispatch: boolean;
  isRemote: boolean;
  isFollowedSource: boolean;
  turnCount: number;
  turnOrdinal: number;
  workspaceId: string | undefined;
  workspacePath: string | undefined;
}

const EMPTY_SESSION_META: TurnCheckpointSessionMeta = Object.freeze({
  isBtw: false,
  isSubagent: false,
  isDispatch: false,
  isRemote: true,
  isFollowedSource: false,
  turnCount: 0,
  turnOrdinal: 0,
  workspaceId: undefined,
  workspacePath: undefined,
});

function selectTurnCheckpointSessionMeta(
  session: Session | undefined,
  sessionId: string | undefined,
  turnId: string | undefined,
): TurnCheckpointSessionMeta {
  if (!session || !sessionId) return EMPTY_SESSION_META;
  const relationship = resolveSessionRelationship(session);
  const isDispatch = resolveSessionDriverId(sessionId, session) === 'dispatch';
  const isRemote = !isLocalWorkspaceSession(session, null) || isDispatch;
  const isFollowedSource = session.externalHistory?.mode === 'follow';
  const turns = session.dialogTurns;
  const index = turnId ? turns.findIndex(turn => turn.id === turnId) : -1;
  return {
    isBtw: relationship.isBtw,
    isSubagent: relationship.isSubagent,
    isDispatch,
    isRemote,
    isFollowedSource,
    turnCount: turns.length,
    turnOrdinal: index >= 0 ? index + 1 : 0,
    workspaceId: session.workspaceId ?? session.config?.workspaceId,
    workspacePath: session.workspacePath ?? session.config?.workspacePath,
  };
}

function sameTurnCheckpointSessionMeta(
  a: TurnCheckpointSessionMeta,
  b: TurnCheckpointSessionMeta,
): boolean {
  return (
    a.isBtw === b.isBtw
    && a.isSubagent === b.isSubagent
    && a.isDispatch === b.isDispatch
    && a.isRemote === b.isRemote
    && a.isFollowedSource === b.isFollowedSource
    && a.turnCount === b.turnCount
    && a.turnOrdinal === b.turnOrdinal
    && a.workspaceId === b.workspaceId
    && a.workspacePath === b.workspacePath
  );
}

export function useTurnCheckpoint({
  sessionId,
  turnId,
  enabled,
}: UseTurnCheckpointOptions): UseTurnCheckpointResult {
  const { t } = useI18n('flow-chat');
  const cachedMetaRef = useRef<TurnCheckpointSessionMeta>(EMPTY_SESSION_META);
  const getSessionMeta = useCallback((): TurnCheckpointSessionMeta => {
    const next = selectTurnCheckpointSessionMeta(
      sessionId ? flowChatStore.getState().sessions.get(sessionId) : undefined,
      sessionId,
      turnId,
    );
    if (sameTurnCheckpointSessionMeta(cachedMetaRef.current, next)) {
      return cachedMetaRef.current;
    }
    cachedMetaRef.current = next;
    return next;
  }, [sessionId, turnId]);

  const sessionMeta = useSyncExternalStore(
    useCallback(
      (notify: () => void) => (sessionId
        ? flowChatStore.subscribeSelector(
            state => selectTurnCheckpointSessionMeta(state.sessions.get(sessionId), sessionId, turnId),
            notify,
            { isEqual: sameTurnCheckpointSessionMeta },
          )
        : () => {}),
      [sessionId, turnId],
    ),
    getSessionMeta,
    getSessionMeta,
  );
  const snapshot = useCheckpointStore(
    useCallback(
      (state: { bySession: Record<string, CheckpointSnapshot> }) => (
        sessionId ? state.bySession[sessionId] ?? EMPTY_CHECKPOINT_SNAPSHOT : EMPTY_CHECKPOINT_SNAPSHOT
      ),
      [sessionId],
    ),
  );
  const loadCheckpoints = useCheckpointStore(state => state.loadCheckpoints);
  const truncateFromTurnIndex = useCheckpointStore(state => state.truncateFromTurnIndex);
  const sessionMachine = useSessionStateMachine(sessionId ?? null);
  const sessionMutation = useSessionMutationStore(state => (
    sessionId ? state.mutations.get(sessionId) : undefined
  ));
  const [dialogOpen, setDialogOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const executionState = sessionMachine && sessionMachine.sessionId === sessionId
    ? sessionMachine.currentState
    : sessionId
      ? stateMachineManager.getCurrentState(sessionId)
      : SessionExecutionState.IDLE;
  const {
    isBtw,
    isSubagent,
    isDispatch,
    isRemote,
    isFollowedSource,
    turnCount,
    turnOrdinal,
    workspaceId,
    workspacePath,
  } = sessionMeta;
  const isIdle = executionState === SessionExecutionState.IDLE;

  const blockedReason: RewindBlockedReason | null = !sessionId || !enabled
    ? null
    : isBtw || isSubagent
      ? null
      : isDispatch
        ? 'dispatch'
        : isRemote
          ? 'remote'
          : isFollowedSource
            ? 'externalFollow'
            : sessionMutation
              ? 'busy'
              : !isIdle
                ? 'sessionBusy'
                : null;

  const visible = Boolean(
    enabled
    && sessionId
    && turnId
    && !isBtw
    && !isSubagent,
  );

  const turnsToRemove = turnOrdinal > 0
    ? Math.max(1, turnCount - turnOrdinal + 1)
    : 1;
  const checkpoint = turnId ? snapshot.checkpointsByTurn[turnId] : undefined;
  const conversationScopeSupported = checkpoint?.boundary === 'before_turn'
    && snapshot.capabilities.conversationOnlyRewind === true;

  const openDialog = useCallback(() => {
    if (!sessionId || !visible || blockedReason !== null) return;
    setError(null);
    setDialogOpen(true);
    // A ready index may predate the turn that just completed.
    if (snapshot.status === 'idle' || snapshot.status === 'error'
      || (snapshot.status === 'ready' && !checkpoint)) {
      void loadCheckpoints(sessionId, { workspaceId, workspacePath }, true);
    }
  }, [
    blockedReason,
    checkpoint,
    loadCheckpoints,
    sessionId,
    snapshot.status,
    visible,
    workspaceId,
    workspacePath,
  ]);

  const closeDialog = useCallback(() => {
    if (busy) return;
    setDialogOpen(false);
    setError(null);
  }, [busy]);

  const confirmRewind = useCallback(async (workspaceScope: RewindWorkspaceScope) => {
    if (!sessionId || !turnId || busy || !visible || blockedReason !== null) return;
    setBusy(true);
    setError(null);
    try {
      const result: RewindExecutionResult = await checkpointApi.rewindToTurn({
        sessionId,
        workspaceId,
        workspacePath,
        targetTurnId: turnId,
        workspaceScope,
      });

      if (result.status === 'recovery_required') {
        setError(t('turnCheckpoint.rewindRecoveryRequired', { reason: result.reason }));
        notificationService.error(t('turnCheckpoint.rewindRecoveryRequired', { reason: result.reason }));
        return;
      }

      if (result.transport === 'checkpoint') {
        if (result.retiredTurnIds.length > 0) {
          markSessionTurnsRetired(sessionId, result.retiredTurnIds);
        }
        await flowChatStore.loadSessionHistory(sessionId, {
          deferFullHistoryUntilActive: true,
        });
      }
      if (result.transport === 'checkpoint' && result.boundaryStorageTurnIndex !== undefined) {
        truncateFromTurnIndex(sessionId, result.boundaryStorageTurnIndex);
      }

      const fromTurnIndex = result.transport === 'legacy'
        ? result.fromTurnIndex
        : Math.max(0, turnOrdinal - 1);
      requestAnimationFrame(() => {
        window.dispatchEvent(new CustomEvent<FlowChatTurnsRolledBackRequest>(
          FLOWCHAT_TURNS_ROLLED_BACK_EVENT,
          { detail: { sessionId, fromTurnIndex } },
        ));
      });

      if (result.composer.kind === 'replace' && result.composer.text.trim().length > 0) {
        globalEventBus.emit('fill-chat-input', {
          content: result.composer.text,
          contexts: [],
        });
      }

      notificationService.success(t('turnCheckpoint.rewindSuccess'));
      setDialogOpen(false);
    } catch (rewindError) {
      log.error('Turn rewind failed', { sessionId, turnId, workspaceScope, error: rewindError });
      const message = rewindError instanceof CheckpointUnsupportedError
        ? t('turnCheckpoint.conversationOnlyUnsupported')
        : rewindError instanceof Error
          ? rewindError.message
          : String(rewindError);
      setError(message);
      notificationService.error(`${t('turnCheckpoint.rewindFailed')}: ${message}`);
    } finally {
      setBusy(false);
    }
  }, [
    blockedReason,
    busy,
    sessionId,
    t,
    truncateFromTurnIndex,
    turnId,
    turnOrdinal,
    visible,
    workspaceId,
    workspacePath,
  ]);

  return {
    visible,
    canRewind: visible && blockedReason === null,
    blockedReason,
    checkpoint,
    snapshot,
    dialogOpen,
    busy,
    error,
    turnsToRemove,
    turnOrdinal,
    conversationScopeSupported,
    openDialog,
    closeDialog,
    confirmRewind,
  };
}
