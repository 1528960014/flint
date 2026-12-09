import { afterEach, describe, expect, it, vi } from 'vitest';

import { FlowChatStore } from '../store/FlowChatStore';
import type { DialogTurn, Session } from '../types/flow-chat';
import {
  areChatInputSessionsSnapshotsEqual,
  chatInputSessionSubscriptionKey,
  createChatInputSessionProjection,
  selectChatInputSessionsSnapshot,
} from './chatInputSessionSubscription';

function session(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'session-1',
    dialogTurns: [],
    status: 'idle',
    config: {},
    createdAt: 1,
    lastActiveAt: 1,
    error: null,
    ...overrides,
  } as Session;
}

describe('chatInputSessionSubscriptionKey', () => {
  it.each<Partial<Session>>([
    { continuationPolicy: 'fresh_only' }, { historyState: 'hydrating' },
    { persistedStatus: 'archived' }, { parentSessionId: 'new-parent' },
    { config: { dispatchTargetRequest: { kind: 'ssh', connectionId: 'host' } } },
    { draft: { workspaceId: 'other', phase: 'editing', turnId: 'first' } },
  ])('invalidates target eligibility when conversation facts change: %j', change => {
    expect(chatInputSessionSubscriptionKey(session(change))).not.toBe(chatInputSessionSubscriptionKey(session()));
  });

  it('invalidates the first-turn lock when projected history counts change', () => {
    expect(chatInputSessionSubscriptionKey(session({ totalTurnCount: 1 }))).not.toBe(
      chatInputSessionSubscriptionKey(session({ totalTurnCount: 0 })),
    );
  });

  it('does not refresh the composer for streamed text or tool progress', () => {
    const turn: DialogTurn = {
      id: 'turn-1',
      sessionId: 'session-1',
      status: 'processing',
      startTime: 1,
      userMessage: { id: 'user-1', content: 'finish the task', timestamp: 1 },
      modelRounds: [],
      recovery: { status: 'recovering', executionGeneration: 1 },
    };
    const before = session({ dialogTurns: [turn] });
    const after = session({
      ...before,
      lastActiveAt: 2,
      dialogTurns: [{
        ...turn,
        modelRounds: [{
          id: 'round-1', index: 1, startTime: 2,
          isStreaming: true, isComplete: false, status: 'streaming',
          items: [{
            id: 'text-1', type: 'text', content: 'Working on it',
            timestamp: 2, isStreaming: true,
          }],
        }],
      }],
    });
    expect(chatInputSessionSubscriptionKey(after)).toBe(chatInputSessionSubscriptionKey(before));
  });
});

it('retains only composer targets and replaces them on metadata or surface changes, not body updates', () => {
  const project = createChatInputSessionProjection(['main', 'child']);
  const main = session({sessionId: 'main'}), child = session({sessionId: 'child'});
  const state = { activeSessionId: '0', sessions: new Map(
    Array.from({ length: 100 }, (_, i) => [String(i), session({sessionId: String(i)})] as const)) };
  state.sessions.set('main', main);
  state.sessions.set('child', child);
  const first = project(state, 1);
  expect([...first.keys()]).toEqual(['main', 'child']);
  state.sessions.set('0', session({ sessionId: '0', title: 'unrelated selected session' }));
  state.sessions.set('main', { ...main, lastActiveAt: 2 });
  expect(project(state, 1)).toBe(first);
  state.sessions.set('main', { ...main, title: 'renamed' });
  const renamed = project(state, 1);
  expect(renamed.get('main')?.title).toBe('renamed');
  const peerChild = { ...child };
  state.sessions.set('child', peerChild);
  expect(project(state, 1)).toBe(renamed);
  expect(project(state, 2).get('child')).toBe(peerChild);
  state.sessions.delete('child');
  expect(project(state, 2).has('child')).toBe(false);
});

describe('chatInputSessionSubscription selector stability', () => {
  afterEach(() => {
    FlowChatStore.getInstance().setState(() => ({
      sessions: new Map(),
      activeSessionId: null,
    }));
  });

  it('does not invoke subscribeSelector callback on streamed chunks or unrelated sessions', () => {
    const store = FlowChatStore.getInstance();
    const targetSession = session({
      sessionId: 'target-session',
      dialogTurns: [{
        id: 'turn-1',
        sessionId: 'target-session',
        status: 'processing',
        startTime: 1,
        userMessage: { id: 'u1', content: 'hello', timestamp: 1 },
        modelRounds: [{
          id: 'round-1',
          index: 0,
          startTime: 1,
          isStreaming: true,
          isComplete: false,
          status: 'streaming',
          items: [{ id: 'text-1', type: 'text', content: 'A', timestamp: 1, isStreaming: true }],
        }],
      }],
    });
    const unrelatedSession = session({ sessionId: 'other-session', title: 'Other' });
    store.setState(() => ({
      sessions: new Map([
        ['target-session', targetSession],
        ['other-session', unrelatedSession],
      ]),
      activeSessionId: 'target-session',
    }));

    const callback = vi.fn();
    const unsubscribe = store.subscribeSelector(
      state => selectChatInputSessionsSnapshot(state, ['target-session']),
      callback,
      { isEqual: areChatInputSessionsSnapshotsEqual },
    );

    // Initial store write establishes baseline on first notification; simulate streaming updates.
    store.updateModelRoundItem('target-session', 'turn-1', 'text-1', { content: 'AB', isStreaming: true });
    expect(callback).toHaveBeenCalledTimes(1);
    callback.mockClear();

    // Subsequent text chunks and unrelated session updates must NOT trigger callback.
    store.updateModelRoundItem('target-session', 'turn-1', 'text-1', { content: 'ABC', isStreaming: true });
    store.updateModelRoundItem('target-session', 'turn-1', 'text-1', { content: 'ABCD', isStreaming: true });
    store.updateSessionTitle('other-session', 'Renamed Other', 'generated');
    expect(callback).not.toHaveBeenCalled();

    // Changing a composer-relevant fact on targetSession DOES trigger callback.
    store.updateSessionMode('target-session', 'Ultimate');
    expect(callback).toHaveBeenCalledTimes(1);

    unsubscribe();
  });
});
