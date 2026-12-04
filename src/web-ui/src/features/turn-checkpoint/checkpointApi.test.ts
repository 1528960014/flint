import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkpointApi, CheckpointUnsupportedError, isCheckpointIpcUnavailable } from './checkpointApi';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  rollbackSessionToTurn: vi.fn(),
}));

vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({
  api: { invoke: mocks.invoke },
}));

vi.mock('@/flow_chat/services/SessionRollbackService', () => ({
  rollbackSessionToTurn: mocks.rollbackSessionToTurn,
}));

const BASE_REQUEST = {
  sessionId: 'session-1',
  workspaceId: 'workspace-1',
  targetTurnId: 'turn-2',
  workspaceScope: 'conversationAndWorkspace' as const,
};

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.rollbackSessionToTurn.mockReset();
});

describe('checkpointApi', () => {
  it('normalizes a checkpoint list and its capability flags', async () => {
    mocks.invoke.mockResolvedValue({
      checkpoints: [
        {
          checkpointId: 'cp-1',
          sessionId: 'session-1',
          turnId: 'turn-1',
          turnIndex: 0,
          boundary: 'after_turn',
          capturedAtMs: 1,
          quality: 'exact',
        },
        { checkpointId: 'bad', sessionId: 'session-1' },
      ],
      capabilities: { conversationOnlyRewind: true },
    });

    const result = await checkpointApi.getTurnCheckpoints({ sessionId: 'session-1' });

    expect(mocks.invoke).toHaveBeenCalledWith('get_turn_checkpoints', {
      request: { sessionId: 'session-1' },
    });
    expect(result.available).toBe(true);
    expect(result.checkpoints).toHaveLength(1);
    expect(result.capabilities.conversationOnlyRewind).toBe(true);
  });

  it('reports unavailable instead of inventing checkpoints when the host lacks the command', async () => {
    mocks.invoke.mockRejectedValue(new Error('Unknown command get_turn_checkpoints'));

    const result = await checkpointApi.getTurnCheckpoints({ sessionId: 'session-1' });

    expect(result).toEqual({ available: false, checkpoints: [], capabilities: {} });
  });

  it('does not silently map a generic not-found error to unavailable', () => {
    expect(isCheckpointIpcUnavailable(new Error('Turn turn-9 not found'))).toBe(false);
    expect(isCheckpointIpcUnavailable(new Error('not_available: turn checkpoints'))).toBe(true);
  });

  it('passes through a completed scoped rewind', async () => {
    mocks.invoke.mockResolvedValue({
      status: 'completed',
      sessionId: 'session-1',
      retiredTurnIds: ['turn-2', 'turn-3'],
      restoredFiles: ['src/a.ts'],
      composer: { kind: 'replace', text: 'redo prompt' },
      boundaryStorageTurnIndex: 2,
      undoSnapshotId: 'undo-1',
    });

    const result = await checkpointApi.rewindToTurn(BASE_REQUEST);

    expect(result).toEqual({
      transport: 'checkpoint',
      status: 'completed',
      retiredTurnIds: ['turn-2', 'turn-3'],
      restoredFiles: ['src/a.ts'],
      composer: { kind: 'replace', text: 'redo prompt' },
      boundaryStorageTurnIndex: 2,
      undoSnapshotId: 'undo-1',
    });
  });

  it.each([
    'Unknown command: rewind_session_to_turn',
    'turn turn-2 has no checkpoint',
  ])('falls back to workspace rollback for %s', async message => {
    mocks.invoke.mockRejectedValue(new Error(message));
    mocks.rollbackSessionToTurn.mockResolvedValue({
      restoredFiles: ['src/a.ts'],
      fromTurnIndex: 2,
      composerText: 'redo prompt',
    });

    const result = await checkpointApi.rewindToTurn(BASE_REQUEST);

    expect(mocks.rollbackSessionToTurn).toHaveBeenCalledWith({
      sessionId: 'session-1',
      targetTurnId: 'turn-2',
      kind: 'rollback',
    });
    expect(result).toEqual({
      transport: 'legacy',
      status: 'completed',
      retiredTurnIds: [],
      restoredFiles: ['src/a.ts'],
      composer: { kind: 'replace', text: 'redo prompt' },
      fromTurnIndex: 2,
    });
  });

  it.each([
    'Unknown command rewind_session_to_turn',
    'turn turn-2 has no checkpoint',
  ])('does not use workspace rollback for conversation-only rewind: %s', async message => {
    mocks.invoke.mockRejectedValue(new Error(message));

    await expect(checkpointApi.rewindToTurn({
      ...BASE_REQUEST,
      workspaceScope: 'conversation',
    })).rejects.toBeInstanceOf(CheckpointUnsupportedError);
    expect(mocks.rollbackSessionToTurn).not.toHaveBeenCalled();
  });

  it('returns recovery_required without falling back to legacy rollback', async () => {
    mocks.invoke.mockResolvedValue({
      status: 'recovery_required',
      mutationId: 'mutation-1',
      affectedFiles: ['src/a.ts'],
      reason: 'unknown outcome',
    });

    const result = await checkpointApi.rewindToTurn(BASE_REQUEST);

    expect(result).toEqual({
      status: 'recovery_required',
      mutationId: 'mutation-1',
      affectedFiles: ['src/a.ts'],
      reason: 'unknown outcome',
    });
    expect(mocks.rollbackSessionToTurn).not.toHaveBeenCalled();
  });

  it('propagates real errors instead of treating them as a missing command', async () => {
    mocks.invoke.mockRejectedValue(new Error('permission denied'));

    await expect(checkpointApi.getTurnCheckpoints({ sessionId: 'session-1' }))
      .rejects.toThrow('permission denied');
  });
});
