import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_CHECKPOINT_SNAPSHOT, useCheckpointStore } from './useCheckpointStore';

const mocks = vi.hoisted(() => ({
  getTurnCheckpoints: vi.fn(),
}));

vi.mock('./checkpointApi', () => ({
  checkpointApi: { getTurnCheckpoints: mocks.getTurnCheckpoints },
}));

function snapshot(sessionId: string) {
  return useCheckpointStore.getState().bySession[sessionId] ?? EMPTY_CHECKPOINT_SNAPSHOT;
}

beforeEach(() => {
  mocks.getTurnCheckpoints.mockReset();
  useCheckpointStore.getState().resetAll();
});

describe('useCheckpointStore', () => {
  it('indexes checkpoints by turn and records capability flags', async () => {
    mocks.getTurnCheckpoints.mockResolvedValue({
      available: true,
      checkpoints: [
        { checkpointId: 'cp-before', sessionId: 'session-1', turnId: 'turn-1', turnIndex: 0, boundary: 'before_turn' },
        { checkpointId: 'cp-after', sessionId: 'session-1', turnId: 'turn-1', turnIndex: 0, boundary: 'after_turn' },
        { checkpointId: 'cp-2', sessionId: 'session-1', turnId: 'turn-2', turnIndex: 1 },
      ],
      capabilities: { conversationOnlyRewind: true },
    });

    await useCheckpointStore.getState().loadCheckpoints('session-1', {});

    const loaded = snapshot('session-1');
    expect(loaded.status).toBe('ready');
    expect(Object.keys(loaded.checkpointsByTurn)).toEqual(['turn-1', 'turn-2']);
    expect(loaded.checkpointsByTurn['turn-1']?.checkpointId).toBe('cp-before');
    expect(loaded.capabilities.conversationOnlyRewind).toBe(true);
  });

  it('marks an older host as unsupported rather than ready with zero checkpoints', async () => {
    mocks.getTurnCheckpoints.mockResolvedValue({
      available: false,
      checkpoints: [],
      capabilities: {},
    });

    await useCheckpointStore.getState().loadCheckpoints('session-1', {});

    expect(snapshot('session-1').status).toBe('unsupported');
  });

  it('keeps the error text for a real load failure', async () => {
    mocks.getTurnCheckpoints.mockRejectedValue(new Error('workspace unreadable'));

    await useCheckpointStore.getState().loadCheckpoints('session-1', {});

    expect(snapshot('session-1').status).toBe('error');
    expect(snapshot('session-1').error).toBe('workspace unreadable');
  });

  it('ignores a stale response that resolves after a newer load', async () => {
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    mocks.getTurnCheckpoints
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const firstLoad = useCheckpointStore.getState().loadCheckpoints('session-1', {}, true);
    const secondLoad = useCheckpointStore.getState().loadCheckpoints('session-1', {}, true);

    second.resolve({ available: true, checkpoints: [
      { checkpointId: 'new', sessionId: 'session-1', turnId: 'turn-2', turnIndex: 1 },
    ] });
    await secondLoad;
    first.resolve({ available: true, checkpoints: [
      { checkpointId: 'old', sessionId: 'session-1', turnId: 'turn-1', turnIndex: 0 },
    ] });
    await firstLoad;

    expect(snapshot('session-1').checkpointsByTurn['turn-2']?.checkpointId).toBe('new');
    expect(snapshot('session-1').checkpointsByTurn['turn-1']).toBeUndefined();
  });

  it('drops checkpoints at and after a rewind boundary', async () => {
    mocks.getTurnCheckpoints.mockResolvedValue({
      available: true,
      checkpoints: [
        { checkpointId: 'cp-1', sessionId: 'session-1', turnId: 'turn-1', turnIndex: 0 },
        { checkpointId: 'cp-2', sessionId: 'session-1', turnId: 'turn-2', turnIndex: 1 },
        { checkpointId: 'cp-3', sessionId: 'session-1', turnId: 'turn-3', turnIndex: 2 },
      ],
    });
    await useCheckpointStore.getState().loadCheckpoints('session-1', {});

    useCheckpointStore.getState().truncateFromTurnIndex('session-1', 1);

    expect(Object.keys(snapshot('session-1').checkpointsByTurn)).toEqual(['turn-1']);
  });
});
