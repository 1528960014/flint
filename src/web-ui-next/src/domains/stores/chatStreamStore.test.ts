import { beforeEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line no-restricted-imports -- unit test importing its own subject
import { flattenSessionItemIds, useChatStreamStore } from './chatStreamStore';

describe('chatStreamStore', () => {
  beforeEach(() => {
    useChatStreamStore.getState().resetAll();
  });

  it('handles optimistic turn creation, atomic server turnId claim, and streaming batch updates', () => {
    const store = useChatStreamStore.getState();
    store.addOptimisticTurn({
      sessionId: 'sess-1',
      clientTurnId: 'client-1',
      content: 'Fix the build',
      now: 1000,
    });

    expect(useChatStreamStore.getState().sessionsById['sess-1']?.turnIds).toEqual(['client-1']);

    store.claimOptimisticTurn('sess-1', 'client-1', 'turn-server-9');
    const afterClaim = useChatStreamStore.getState();
    expect(afterClaim.sessionsById['sess-1']?.turnIds).toEqual(['turn-server-9']);
    expect(afterClaim.turnsById['client-1']).toBeUndefined();
    expect(afterClaim.turnsById['turn-server-9']?.turnId).toBe('turn-server-9');

    store.applyStreamBatch({
      textUpdates: [
        {
          sessionId: 'sess-1',
          turnId: 'turn-server-9',
          roundId: 'r-1',
          itemId: 'item-text-1',
          kind: 'assistant_text',
          text: 'Inspecting workspace...',
          status: 'streaming',
          createdAt: 1010,
          updatedAt: 1020,
        },
      ],
      toolUpdates: [
        {
          mergeKey: 'k1',
          sessionId: 'sess-1',
          turnId: 'turn-server-9',
          roundId: 'r-1',
          itemId: 'item-tool-1',
          toolCallId: 'tc-1',
          toolName: 'read_file',
          status: 'completed',
          toolInput: { path: 'src/index.ts' },
          updatedAt: 1030,
        },
      ],
    });

    const ordered = flattenSessionItemIds(useChatStreamStore.getState(), 'sess-1');
    expect(ordered).toEqual(['client-1:user', 'item-text-1', 'item-tool-1']);

    store.setTurnStatus('sess-1', 'turn-server-9', 'completed');
    expect(useChatStreamStore.getState().itemsById['item-text-1']?.status).toBe('completed');
    expect(useChatStreamStore.getState().sessionsById['sess-1']?.phase).toBe('idle');
  });

  it('hydrates restored snapshots and truncates turns cleanly on Scoped Rewind', () => {
    const store = useChatStreamStore.getState();
    store.applyRestoredView({
      sessionId: 'sess-2',
      streamId: 'str-9',
      cursor: 24,
      turns: [
        {
          turnId: 't1',
          userText: 'First prompt',
          modelRounds: [{ id: 'r1', items: [{ id: 'a1', type: 'assistant_text', text: 'First reply' }] }],
        },
        {
          turnId: 't2',
          userText: 'Second prompt',
          modelRounds: [{ id: 'r2', items: [{ id: 'a2', type: 'assistant_text', text: 'Second reply' }] }],
        },
      ],
    });

    expect(useChatStreamStore.getState().sessionsById['sess-2']?.turnIds).toEqual(['t1', 't2']);
    expect(useChatStreamStore.getState().sessionsById['sess-2']?.cursor).toBe(24);

    store.truncateAfterTurn('sess-2', 't1');
    const afterRewind = useChatStreamStore.getState();
    expect(afterRewind.sessionsById['sess-2']?.turnIds).toEqual(['t1']);
    expect(afterRewind.turnsById['t2']).toBeUndefined();
    expect(afterRewind.itemsById['a2']).toBeUndefined();
    expect(afterRewind.itemsById['a1']?.text).toBe('First reply');
  });
});
