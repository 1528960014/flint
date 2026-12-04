import { api } from '@/infrastructure/api/service-api/ApiClient';
import { isNotAvailableError } from '@/infrastructure/api/errors/TauriCommandError';
import { rollbackSessionToTurn } from '@/flow_chat/services/SessionRollbackService';
import type {
  ListTurnCheckpointsRequest,
  ListTurnCheckpointsResult,
  RewindExecutionResult,
  RewindSessionToTurnRequest,
  RewindSessionToTurnResult,
  TurnCheckpointCapabilities,
  TurnCheckpointSummary,
} from './types';

/**
 * M12 turn-checkpoint IPC.
 *
 * The host contract is additive: an older host has neither command. Every call
 * therefore fails closed into an explicit capability result, never into a fake
 * checkpoint or a rewind that silently uses a different scope.
 *
 * `rewindToTurn` keeps one working path today. The legacy
 * `rollback_session_to_turn` restores conversation plus workspace snapshot, so
 * it is the fallback for `conversationAndWorkspace` on older hosts or turns
 * that predate checkpoints. Conversation-only must not change workspace files.
 */

export class CheckpointUnsupportedError extends Error {
  readonly code = 'checkpoint_unsupported';

  constructor(readonly capability: 'list' | 'conversationOnlyRewind') {
    super(capability === 'list'
      ? 'Turn checkpoints are not available on this host'
      : 'Conversation-only rewind is not available on this host');
    this.name = 'CheckpointUnsupportedError';
  }
}

export interface CheckpointListOutcome extends ListTurnCheckpointsResult {
  available: boolean;
  capabilities: TurnCheckpointCapabilities;
}

const MISSING_COMMAND_PATTERNS = [
  'unknown command',
  'command not found',
  'not a valid command',
  'is not registered',
  'method not found',
  'no such command',
  'not implemented',
];

function readErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) {
    return typeof error.message === 'string' ? error.message : String(error.message ?? '');
  }
  return '';
}

/**
 * A missing command and a host that deliberately reports `not_available` both
 * mean "this build cannot do it". Do not match generic "not found": that can
 * describe a missing turn or workspace and would hide a real failure.
 */
export function isCheckpointIpcUnavailable(error: unknown): boolean {
  if (isNotAvailableError(error)) return true;
  const message = readErrorMessage(error).toLowerCase();
  return MISSING_COMMAND_PATTERNS.some(pattern => message.includes(pattern));
}

function normalizeCapabilities(
  capabilities: TurnCheckpointCapabilities | undefined,
): TurnCheckpointCapabilities {
  return capabilities?.conversationOnlyRewind === true
    ? { conversationOnlyRewind: true }
    : {};
}

function normalizeCheckpoints(result: ListTurnCheckpointsResult): TurnCheckpointSummary[] {
  return Array.isArray(result?.checkpoints)
    ? result.checkpoints.filter(checkpoint => (
        checkpoint
        && typeof checkpoint.checkpointId === 'string'
        && typeof checkpoint.turnId === 'string'
      ))
    : [];
}

export const checkpointApi = {
  async getTurnCheckpoints(
    request: ListTurnCheckpointsRequest,
  ): Promise<CheckpointListOutcome> {
    try {
      const result = await api.invoke<ListTurnCheckpointsResult>('get_turn_checkpoints', {
        request,
      });
      return {
        available: true,
        checkpoints: normalizeCheckpoints(result),
        capabilities: normalizeCapabilities(result?.capabilities),
      };
    } catch (error) {
      if (isCheckpointIpcUnavailable(error)) {
        return {
          available: false,
          checkpoints: [],
          capabilities: {},
        };
      }
      throw error;
    }
  },

  async rewindToTurn(
    request: RewindSessionToTurnRequest,
  ): Promise<RewindExecutionResult> {
    try {
      const result = await api.invoke<RewindSessionToTurnResult>('rewind_session_to_turn', {
        request,
      });
      if (result.status === 'recovery_required') {
        return result;
      }
      return {
        transport: 'checkpoint',
        status: 'completed',
        retiredTurnIds: result.retiredTurnIds ?? [],
        restoredFiles: result.restoredFiles ?? [],
        composer: result.composer ?? { kind: 'preserve' },
        boundaryStorageTurnIndex: result.boundaryStorageTurnIndex,
        undoSnapshotId: result.undoSnapshotId,
      };
    } catch (error) {
      // The desktop string-error contract carries the exact missing target ID.
      const missingCheckpoint = readErrorMessage(error) === `turn ${request.targetTurnId} has no checkpoint`;
      if (!missingCheckpoint && !isCheckpointIpcUnavailable(error)) throw error;
      if (request.workspaceScope === 'conversation') {
        throw new CheckpointUnsupportedError('conversationOnlyRewind');
      }
      return checkpointApi.rewindWithLegacyRollback(request);
    }
  },

  /**
   * Fallback used only for `conversationAndWorkspace`. The legacy service owns
   * the mutation lease, surface scope, history reload, and unknown-outcome
   * recovery, so the dialog must not reimplement those steps.
   */
  async rewindWithLegacyRollback(
    request: RewindSessionToTurnRequest,
  ): Promise<RewindExecutionResult> {
    const result = await rollbackSessionToTurn({
      sessionId: request.sessionId,
      targetTurnId: request.targetTurnId,
      kind: 'rollback',
    });
    return {
      transport: 'legacy',
      status: 'completed',
      retiredTurnIds: [],
      restoredFiles: result.restoredFiles,
      composer: result.composerText
        ? { kind: 'replace', text: result.composerText }
        : { kind: 'preserve' },
      fromTurnIndex: result.fromTurnIndex,
    };
  },
};
