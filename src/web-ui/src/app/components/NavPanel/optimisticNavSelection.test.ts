import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginOptimisticSessionSelection,
  beginOptimisticWorkspaceSelection,
  clearOptimisticNavSelection,
  getOptimisticNavSelectionSnapshot,
  subscribeOptimisticNavSelection,
} from './optimisticNavSelection';

describe('optimisticNavSelection', () => {
  afterEach(() => {
    clearOptimisticNavSelection();
    vi.useRealTimers();
  });

  it('immediately reflects workspace and session selections and ignores stale clears', () => {
    const listener = vi.fn();
    const unsub = subscribeOptimisticNavSelection(listener);

    const firstToken = beginOptimisticWorkspaceSelection('assistant-a');
    expect(getOptimisticNavSelectionSnapshot()).toMatchObject({
      workspaceId: 'assistant-a',
      sessionId: null,
      token: firstToken,
    });

    const secondToken = beginOptimisticSessionSelection('session-2', 'assistant-b');
    expect(getOptimisticNavSelectionSnapshot()).toMatchObject({
      workspaceId: 'assistant-b',
      sessionId: 'session-2',
      token: secondToken,
    });

    // Clearing the superseded first request must not erase the newer selection.
    clearOptimisticNavSelection(firstToken);
    expect(getOptimisticNavSelectionSnapshot().workspaceId).toBe('assistant-b');
    expect(getOptimisticNavSelectionSnapshot().sessionId).toBe('session-2');

    clearOptimisticNavSelection(secondToken);
    expect(getOptimisticNavSelectionSnapshot().workspaceId).toBeNull();
    expect(getOptimisticNavSelectionSnapshot().sessionId).toBeNull();
    expect(listener).toHaveBeenCalledTimes(3);

    unsub();
  });

  it('auto-clears lingering optimistic selection after safety timeout', () => {
    vi.useFakeTimers();
    beginOptimisticWorkspaceSelection('assistant-a');
    expect(getOptimisticNavSelectionSnapshot().workspaceId).toBe('assistant-a');

    vi.advanceTimersByTime(2500);
    expect(getOptimisticNavSelectionSnapshot().workspaceId).toBeNull();
  });
});
