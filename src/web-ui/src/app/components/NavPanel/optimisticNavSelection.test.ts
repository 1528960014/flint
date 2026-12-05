import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginOptimisticSessionSelection,
  beginOptimisticTopActionSelection,
  beginOptimisticWorkspaceSelection,
  clearOptimisticNavSelection,
  getOptimisticNavSelectionSnapshot,
  scheduleOptimisticTopAction,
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
      topActionId: null,
      token: firstToken,
    });

    const secondToken = beginOptimisticSessionSelection('session-2', 'assistant-b');
    expect(getOptimisticNavSelectionSnapshot()).toMatchObject({
      workspaceId: 'assistant-b',
      sessionId: 'session-2',
      topActionId: null,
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

  it('tracks top-action optimistic selection, clears prior workspace selection, and settles scheduled work', async () => {
    beginOptimisticWorkspaceSelection('assistant-a');
    const firstToken = beginOptimisticTopActionSelection('personal-overview');
    expect(getOptimisticNavSelectionSnapshot()).toMatchObject({
      workspaceId: null,
      sessionId: null,
      topActionId: 'personal-overview',
      token: firstToken,
    });

    const staleRun = vi.fn();
    const latestRun = vi.fn();
    const secondToken = beginOptimisticTopActionSelection('super-agent');
    scheduleOptimisticTopAction(firstToken, staleRun);
    scheduleOptimisticTopAction(secondToken, latestRun);

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(staleRun).not.toHaveBeenCalled();
    expect(latestRun).toHaveBeenCalledTimes(1);
    expect(getOptimisticNavSelectionSnapshot().topActionId).toBeNull();
  });

  it('auto-clears lingering optimistic selection after safety timeout', () => {
    vi.useFakeTimers();
    beginOptimisticWorkspaceSelection('assistant-a');
    expect(getOptimisticNavSelectionSnapshot().workspaceId).toBe('assistant-a');

    vi.advanceTimersByTime(2500);
    expect(getOptimisticNavSelectionSnapshot().workspaceId).toBeNull();
  });
});
