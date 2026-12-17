// @vitest-environment jsdom
import React, { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activateSurface, LOCAL_SURFACE_ID } from '@/infrastructure/peer-device/deviceSurface';
import { useActiveSession, useModernFlowChatStore } from '@/flow_chat/store/modernFlowChatStore';
import { startAutoSync } from '@/flow_chat/services/storeSync';
import { useConversationViewScope } from '@/flow_chat/contexts/conversationViewScope';
import { useSceneStore } from '@/app/stores/sceneStore';
import { getSessionSceneTabId } from '@/app/components/SceneBar/types';
import type { Session } from '@/flow_chat/types/flow-chat';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type Listener = () => void;

const storeHarness = vi.hoisted(() => {
  const listeners = new Set<Listener>();
  const state = {
    activeSessionId: null as string | null,
    sessions: new Map<string, Session>(),
  };
  const notify = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };
  const subscribe = (listener: Listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const subscribeSelector = <T,>(
    selector: (current: typeof state) => T,
    listener: (next: T, prev: T) => void,
  ) => {
    let previous = selector(state);
    return subscribe(() => {
      const next = selector(state);
      if (!Object.is(next, previous)) {
        const prev = previous;
        previous = next;
        listener(next, prev);
      }
    });
  };
  return { state, notify, subscribe, subscribeSelector };
});

const counters = vi.hoisted(() => ({
  mounts: new Map<string, number>(),
  unmounts: new Map<string, number>(),
  renders: new Map<string, number>(),
  syncHookCalls: 0,
}));

vi.mock('@/flow_chat/store/FlowChatStore', () => ({
  flowChatStore: {
    getState: () => storeHarness.state,
    subscribe: storeHarness.subscribe,
    subscribeSelector: storeHarness.subscribeSelector,
  },
}));

vi.mock('@/flow_chat/components/modern/useFlowChatSync', () => ({
  useFlowChatSync: () => {
    counters.syncHookCalls += 1;
  },
}));

vi.mock('@/flow_chat/components/modern/ModernFlowChatContainer', () => ({
  ModernFlowChatContainer: ({ isViewportActive }: { isViewportActive?: boolean }) => {
    const scope = useConversationViewScope();
    const session = useActiveSession();
    const id = scope?.sessionId ?? session?.sessionId ?? 'empty';
    counters.renders.set(id, (counters.renders.get(id) ?? 0) + 1);
    useEffect(() => {
      counters.mounts.set(id, (counters.mounts.get(id) ?? 0) + 1);
      return () => {
        counters.unmounts.set(id, (counters.unmounts.get(id) ?? 0) + 1);
      };
    }, [id]);
    return (
      <div
        data-testid={`mock-flowchat-${id}`}
        data-active={String(Boolean(isViewportActive))}
        data-title={session?.title ?? ''}
        data-turn-count={String(session?.dialogTurns?.length ?? 0)}
      />
    );
  },
}));

import { KeepAliveFlowChatHost, reconcileHotSessionPool } from './KeepAliveFlowChatHost';

function makeSession(sessionId: string, title = `Title ${sessionId}`, turnCount = 1): Session {
  const dialogTurns = Array.from({ length: turnCount }, (_, index) => ({
    id: `${sessionId}-turn-${index}`,
    sessionId,
    userMessage: { id: `u-${index}`, content: `msg ${index}`, timestamp: index },
    modelRounds: [],
    status: 'completed' as const,
    startTime: index,
  }));
  return {
    sessionId,
    title,
    titleStatus: 'generated',
    dialogTurns,
    status: 'idle',
    config: { modelName: 'test' },
    createdAt: 1,
    lastActiveAt: 1,
    error: null,
  };
}

function setSessionTabs(sessionIds: string[], surfaceId = LOCAL_SURFACE_ID) {
  useSceneStore.setState({
    openTabs: sessionIds.map((sessionId, index) => {
      const session = { surfaceId, workspaceKey: '["workspace","ws-1"]', sessionId };
      return {
        id: getSessionSceneTabId(session),
        session,
        lastUsed: index + 1,
      };
    }),
    pendingTabId: null,
  });
}

describe('KeepAliveFlowChatHost', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    activateSurface(LOCAL_SURFACE_ID);
    storeHarness.state.activeSessionId = null;
    storeHarness.state.sessions = new Map();
    counters.mounts.clear();
    counters.unmounts.clear();
    counters.renders.clear();
    counters.syncHookCalls = 0;
    useSceneStore.setState({ openTabs: [], pendingTabId: null });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    activateSurface(LOCAL_SURFACE_ID);
  });

  it('keeps hot sessions mounted without remounting or reordering DOM when switching A -> B -> A', () => {
    const a = makeSession('a', 'Session A', 2);
    const b = makeSession('b', 'Session B', 3);
    storeHarness.state.sessions.set('a', a);
    storeHarness.state.sessions.set('b', b);
    storeHarness.state.activeSessionId = 'a';
    setSessionTabs(['a', 'b']);

    act(() => root.render(<KeepAliveFlowChatHost isSceneActive />));

    const nodeA = container.querySelector('[data-testid="mock-flowchat-a"]');
    expect(nodeA).not.toBeNull();
    expect(counters.mounts.get('a')).toBe(1);
    expect(counters.unmounts.get('a')).toBeUndefined();

    // Switch to B
    act(() => {
      storeHarness.state.activeSessionId = 'b';
      storeHarness.notify();
    });

    const nodeB = container.querySelector('[data-testid="mock-flowchat-b"]');
    expect(nodeB).not.toBeNull();
    expect(container.querySelector('[data-testid="mock-flowchat-a"]')).toBe(nodeA);
    expect(counters.unmounts.get('a')).toBeUndefined();

    const slotsAfterB = Array.from(container.querySelectorAll('[data-testid="chat-pane-session-slot"]'));
    expect(slotsAfterB.map(el => el.getAttribute('data-hot-session-id'))).toEqual(['a', 'b']);
    expect(slotsAfterB[0].getAttribute('data-session-slot-active')).toBe('false');
    expect(slotsAfterB[1].getAttribute('data-session-slot-active')).toBe('true');

    // Switch back to A with a bumped lastActiveAt clone (mirrors flowChatStore.switchSession)
    const rendersBeforeReturn = counters.renders.get('a') ?? 0;
    act(() => {
      storeHarness.state.sessions.set('a', { ...a, lastActiveAt: Date.now() + 500 });
      storeHarness.state.activeSessionId = 'a';
      storeHarness.notify();
    });

    expect(container.querySelector('[data-testid="mock-flowchat-a"]')).toBe(nodeA);
    expect(counters.mounts.get('a')).toBe(1);
    expect(counters.unmounts.get('a')).toBeUndefined();
    // Slot order stays stable: ['a', 'b']
    const slotsAfterReturn = Array.from(container.querySelectorAll('[data-testid="chat-pane-session-slot"]'));
    expect(slotsAfterReturn.map(el => el.getAttribute('data-hot-session-id'))).toEqual(['a', 'b']);
    // Only the slot visibility prop flip renders once; lastActiveAt-only clone does not cause an extra store sync render.
    expect((counters.renders.get('a') ?? 0) - rendersBeforeReturn).toBe(1);
  });

  it('pauses background streaming updates while hidden and flushes synchronously on return', () => {
    const a = makeSession('a', 'Session A', 1);
    const b = makeSession('b', 'Session B', 1);
    storeHarness.state.sessions.set('a', a);
    storeHarness.state.sessions.set('b', b);
    storeHarness.state.activeSessionId = 'a';
    setSessionTabs(['a', 'b']);

    act(() => root.render(<KeepAliveFlowChatHost isSceneActive />));

    // Switch to B so A is hidden
    act(() => {
      storeHarness.state.activeSessionId = 'b';
      storeHarness.notify();
    });

    const rendersWhileHiddenStart = counters.renders.get('a') ?? 0;

    // Simulate multiple 60Hz streaming mutations on background session A
    act(() => {
      storeHarness.state.sessions.set('a', makeSession('a', 'Session A Updated 1', 2));
      storeHarness.notify();
      storeHarness.state.sessions.set('a', makeSession('a', 'Session A Updated 2', 3));
      storeHarness.notify();
    });

    // Hidden slot A had zero re-renders during background streaming
    expect(counters.renders.get('a')).toBe(rendersWhileHiddenStart);

    // Activate A again -> synchronously flushes latest title and turn count
    act(() => {
      storeHarness.state.activeSessionId = 'a';
      storeHarness.notify();
    });

    const nodeA = container.querySelector('[data-testid="mock-flowchat-a"]');
    expect(nodeA?.getAttribute('data-title')).toBe('Session A Updated 2');
    expect(nodeA?.getAttribute('data-turn-count')).toBe('3');
  });

  it('evicts the least-recently-used inactive slot when exceeding maxHotSessions and evicts closed tabs immediately', () => {
    for (const id of ['s1', 's2', 's3', 's4']) {
      storeHarness.state.sessions.set(id, makeSession(id));
    }
    setSessionTabs(['s1', 's2', 's3', 's4']);
    storeHarness.state.activeSessionId = 's1';

    act(() => root.render(<KeepAliveFlowChatHost isSceneActive maxHotSessions={3} />));

    for (const id of ['s2', 's3']) {
      act(() => {
        storeHarness.state.activeSessionId = id;
        storeHarness.notify();
      });
    }

    // Touch s1 so s2 becomes the least-recently-used slot
    act(() => {
      storeHarness.state.activeSessionId = 's1';
      storeHarness.notify();
    });

    // Open s4 -> s2 should be evicted, s1 and s3 retained
    act(() => {
      storeHarness.state.activeSessionId = 's4';
      storeHarness.notify();
    });

    expect(
      Array.from(container.querySelectorAll('[data-testid="chat-pane-session-slot"]'))
        .map(el => el.getAttribute('data-hot-session-id')),
    ).toEqual(['s1', 's3', 's4']);
    expect(counters.unmounts.get('s2')).toBe(1);

    // Close tab s3 -> immediately evicted from the keep-alive pool
    act(() => {
      setSessionTabs(['s1', 's4']);
    });

    expect(
      Array.from(container.querySelectorAll('[data-testid="chat-pane-session-slot"]'))
        .map(el => el.getAttribute('data-hot-session-id')),
    ).toEqual(['s1', 's4']);
    expect(counters.unmounts.get('s3')).toBe(1);
  });

  it('pauses active slot projection updates when isSceneActive=false without releasing scoped projection back to defaultModernFlowChatStore, and flushes on reactivation', () => {
    const a = makeSession('a', 'Session A', 1);
    storeHarness.state.sessions.set('a', a);
    storeHarness.state.activeSessionId = 'a';
    setSessionTabs(['a']);

    const stopAutoSync = startAutoSync();
    const setActiveSessionSpy = vi.spyOn(useModernFlowChatStore.getState(), 'setActiveSession');
    try {
      act(() => root.render(<KeepAliveFlowChatHost isSceneActive />));
      expect(container.querySelector('[data-testid="mock-flowchat-a"]')?.getAttribute('data-title')).toBe('Session A');
      setActiveSessionSpy.mockClear();
      useModernFlowChatStore.getState().clear();

      // Leave the session scene (e.g. switched to Personal Overview / SuperAgent):
      // the active slot must pause its own streaming projection updates AND keep
      // its scoped projection claim so the always-on global `startAutoSync()`
      // does NOT start rebuilding `defaultModernFlowChatStore.virtualItems`.
      act(() => root.render(<KeepAliveFlowChatHost isSceneActive={false} />));
      const slotEl = container.querySelector<HTMLDivElement>('[data-hot-session-id="a"]');
      expect(slotEl?.inert).toBe(true);
      const rendersWhileSceneHidden = counters.renders.get('a') ?? 0;

      act(() => {
        storeHarness.state.sessions.set('a', makeSession('a', 'Background Stream 1', 2));
        storeHarness.notify();
        storeHarness.state.sessions.set('a', makeSession('a', 'Background Stream 2', 3));
        storeHarness.notify();
      });

      expect(counters.renders.get('a')).toBe(rendersWhileSceneHidden);
      expect(container.querySelector('[data-testid="mock-flowchat-a"]')?.getAttribute('data-title')).toBe('Session A');
      expect(setActiveSessionSpy).not.toHaveBeenCalled();
      expect(useModernFlowChatStore.getState().virtualItems).toHaveLength(0);

      // Return to the session scene -> synchronously catches up to latest session state.
      act(() => root.render(<KeepAliveFlowChatHost isSceneActive />));
      expect(slotEl?.inert).toBe(false);
      const nodeA = container.querySelector('[data-testid="mock-flowchat-a"]');
      expect(nodeA?.getAttribute('data-title')).toBe('Background Stream 2');
      expect(nodeA?.getAttribute('data-turn-count')).toBe('3');
    } finally {
      setActiveSessionSpy.mockRestore();
      stopAutoSync();
    }
  });

  it('reconcileHotSessionPool preserves stable order and drops removed sessions', () => {
    const result = reconcileHotSessionPool(['a', 'b', 'c'], ['a', 'b', 'c'], {
      activeSessionId: 'd',
      existingSessionIds: new Set(['a', 'c', 'd']),
      openTabSessionIds: new Set(['a', 'c', 'd']),
      hasSurfaceSessionTabs: true,
      maxSlots: 2,
    });
    expect(result.slots).toEqual(['c', 'd']);
    expect(result.lruOrder).toEqual(['c', 'd']);
  });
});
