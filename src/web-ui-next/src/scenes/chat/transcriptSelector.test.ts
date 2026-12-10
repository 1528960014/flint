import { beforeEach, describe, expect, it } from 'vitest';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { makeTranscriptSelector } from './transcriptSelector';

describe('transcript invalidation boundaries', () => {
  const state = useChatStreamStore.getState;
  beforeEach(() => state().resetAll());
  it('does not invalidate virtual rows for a cursor, text delta, unrelated session or optimistic ID acknowledgement', () => {
    const select = makeTranscriptSelector('s');
    state().addOptimisticTurn({ sessionId: 's', clientTurnId: 't', content: '起点' });
    const chunk = { sessionId: 's', turnId: 't', roundId: 'r', itemId: 'answer', kind: 'assistant_text' as const,
      text: '一', status: 'streaming' as const, createdAt: 1, updatedAt: 2 };
    state().applyStreamBatch({ textUpdates: [chunk], toolUpdates: [] });
    const rendered = select(state());
    state().setWatermark('s', 'stream', 9); expect(select(state())).toBe(rendered);
    state().applyStreamBatch({ textUpdates: [{ ...chunk, text: '一二', updatedAt: 3 }], toolUpdates: [] });
    expect(select(state())).toBe(rendered);
    state().ensureTurn({ sessionId: 'other', turnId: 'elsewhere' }); expect(select(state())).toBe(rendered);
    state().claimOptimisticTurn('s','t','server');
    expect(select(state()).messages).toEqual(rendered.messages); // same bubble keys on reconciliation
    state().retireTurns('s',['server']);
    expect(select(state()).rows).toEqual([]);
  });

  it('notices a previously empty user message and later status of an older tool group', () => {
    const select = makeTranscriptSelector('s');
    state().ensureTurn({ sessionId:'s', turnId:'first' });
    const tool = { sessionId:'s', turnId:'first', roundId:'one', toolName:'Read', updatedAt:1 };
    const patches = ['a','b'].map(id => ({ ...tool, mergeKey:id, itemId:id, toolCallId:id, status:'streaming' as const }));
    state().applyStreamBatch({ textUpdates:[], toolUpdates:patches });
    state().ensureTurn({ sessionId:'s',turnId:'later',userText:'tail' });
    expect(select(state()).rows[0]).toMatchObject({ kind:'exploration', running:2 });
    state().applyStreamBatch({ textUpdates:[], toolUpdates:[{ ...patches[0]!, status:'failed' }] });
    expect(select(state()).rows[0]).toMatchObject({ failed:1, running:1 });
    state().ensureTurn({ sessionId:'s',turnId:'first',userText:'晚到的原问题' });
    expect(select(state()).messages).toEqual(['first:user','a','b','later:user']);
  });
});
