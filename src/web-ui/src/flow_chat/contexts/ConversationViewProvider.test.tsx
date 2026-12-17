/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activateSurface, LOCAL_SURFACE_ID } from '@/infrastructure/peer-device/deviceSurface';
import type { Session } from '../types/flow-chat';
import { ConversationViewProvider } from './ConversationViewProvider';
import { useActiveSession } from '../store/modernFlowChatStore';
import { useActiveSessionState, type ActiveSessionState } from '../hooks/useActiveSessionState';
import { useContextStoreApi } from '@/shared/stores/contextStore';
import { useChatInputState } from '../store/chatInputStateStore';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const source = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { sessions: new Map<string, Session>(), activeSessionId: 'main' };
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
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
  return { state, listeners, notify, subscribe, subscribeSelector };
});
vi.mock('../store/FlowChatStore', () => ({ flowChatStore: {
  getState: () => source.state,
  subscribe: source.subscribe,
  subscribeSelector: source.subscribeSelector,
} }));

function makeTurn(sessionId: string, index: number) {
  return {
    id: `${sessionId}-turn-${index}`,
    sessionId,
    userMessage: {
      id: `user-${sessionId}-${index}`,
      content: `Turn ${index}`,
      timestamp: 1000 + index,
      metadata: {},
    },
    modelRounds: [],
    status: 'completed' as const,
    startTime: 1000 + index,
  };
}

function makeSession(
  sessionId: string,
  overrides: Partial<Session> & { turnCount?: number } = {},
): Session {
  const { turnCount = 1, ...rest } = overrides;
  return {
    sessionId,
    title: overrides.title ?? `Title ${sessionId}`,
    dialogTurns: Array.from({ length: turnCount }, (_, idx) => makeTurn(sessionId, idx)),
    status: 'idle',
    config: {},
    createdAt: 1000,
    lastActiveAt: 1000,
    error: null,
    todos: [],
    historyState: 'ready',
    isPartial: false,
    ...rest,
  } as unknown as Session;
}

describe('concurrent conversation views', () => {
  afterEach(() => {
    activateSurface(LOCAL_SURFACE_ID);
    source.state.sessions = new Map();
    source.state.activeSessionId = 'main';
    source.listeners.clear();
  });

  it('isolates selection, attachments and composer geometry while observing the same runtime records', async () => {
    source.state.sessions = new Map([
      ['main', makeSession('main', { turnCount: 0 })],
      ['float', makeSession('float', { turnCount: 0 })],
    ]);
    const seen = new Map<string, { session: Session | null; contexts: ReturnType<typeof useContextStoreApi>; height: number; setHeight: (height: number) => void }>();
    function Probe({ id }: { id: string }) {
      const active = useActiveSession();
      const contexts = useContextStoreApi();
      const height = useChatInputState(s => s.inputHeight);
      const setHeight = useChatInputState(s => s.setInputHeight);
      seen.set(id, { session: active, contexts, height, setHeight });
      return null;
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => root.render(<>
      <ConversationViewProvider scope={{ surfaceId: 'local', sessionId: 'main', viewId: 'main', presentation: 'standard' }}><Probe id="main" /></ConversationViewProvider>
      <ConversationViewProvider scope={{ surfaceId: 'local', sessionId: 'float', viewId: 'float', presentation: 'compact' }}><Probe id="float" /></ConversationViewProvider>
    </>));
    const originalHeight = seen.get('main')!.height;
    await act(async () => {
      seen.get('float')!.setHeight(originalHeight + 100);
      seen.get('float')!.contexts.getState().addContext({ id: 'float-file', type: 'file', name: 'own.ts', path: '/own.ts' } as never);
      source.state.activeSessionId = 'another';
      source.state.sessions = new Map(source.state.sessions);
      source.state.sessions.set('float', { ...source.state.sessions.get('float')!, title: 'Updated by Runtime' });
      source.notify();
    });
    expect(seen.get('main')!.session?.sessionId).toBe('main');
    expect(seen.get('float')!.session).toBe(source.state.sessions.get('float'));
    expect(seen.get('main')!.height).toBe(originalHeight);
    expect(seen.get('main')!.contexts.getState().contexts).toEqual([]);
    expect(seen.get('float')!.contexts.getState().contexts).toHaveLength(1);
    expect(source.state.activeSessionId).toBe('another');
    await act(async () => root.unmount());
    expect(source.listeners.size).toBe(0);
  });

  it('pauses streaming projection and useActiveSessionState wakeups while isActive=false, flushes on reactivate, and handles eviction/deletion/surface switches without mutating FlowChatStore', async () => {
    source.state.sessions = new Map([['stream-1', makeSession('stream-1', { title: 'Initial', turnCount: 2, status: 'idle' })]]);
    let renderCount = 0;
    let latestSession: Session | null = null;
    let latestActiveState: ActiveSessionState | null = null;
    function Probe() {
      renderCount += 1;
      latestSession = useActiveSession();
      latestActiveState = useActiveSessionState();
      return null;
    }

    const scope = { surfaceId: LOCAL_SURFACE_ID, sessionId: 'stream-1', viewId: 'super-agent-chief', presentation: 'compact' as const };
    const container = document.createElement('div');
    const root = createRoot(container);

    await act(async () => root.render(
      <ConversationViewProvider scope={scope} isActive={true}><Probe /></ConversationViewProvider>,
    ));
    expect(latestSession?.title).toBe('Initial');
    expect(latestSession?.dialogTurns).toHaveLength(2);
    expect(latestActiveState?.status).toBe('idle');

    // Switch inactive: background streaming chunks & status changes must NOT
    // trigger projection rebuilds or useActiveSessionState re-renders.
    await act(async () => root.render(
      <ConversationViewProvider scope={scope} isActive={false}><Probe /></ConversationViewProvider>,
    ));
    const rendersAfterInactive = renderCount;

    await act(async () => {
      source.state.sessions = new Map(source.state.sessions);
      source.state.sessions.set('stream-1', makeSession('stream-1', { title: 'Chunk 1', turnCount: 2, status: 'active' }));
      source.notify();
      source.state.sessions = new Map(source.state.sessions);
      source.state.sessions.set('stream-1', makeSession('stream-1', { title: 'Chunk 2', turnCount: 3, status: 'active' }));
      source.notify();
    });

    expect(renderCount).toBe(rendersAfterInactive);
    expect(latestSession?.title).toBe('Initial');
    expect(latestSession?.dialogTurns).toHaveLength(2);
    expect(latestActiveState?.status).toBe('idle');

    // Reactivating immediately flushes both the latest projection and active session state.
    await act(async () => root.render(
      <ConversationViewProvider scope={scope} isActive={true}><Probe /></ConversationViewProvider>,
    ));
    expect(latestSession?.title).toBe('Chunk 2');
    expect(latestSession?.dialogTurns).toHaveLength(3);
    expect(latestActiveState?.status).toBe('active');

    // Switch inactive again and verify Stage-1 tail trim, Stage-2 metadata-only
    // eviction, surface switch, and deletion still release view-local projection
    // while never clearing the shared FlowChatStore record.
    await act(async () => root.render(
      <ConversationViewProvider scope={scope} isActive={false}><Probe /></ConversationViewProvider>,
    ));

    // Stage-1 tail trim (3 -> 1 turn): view drops pre-eviction turns immediately.
    await act(async () => {
      source.state.sessions = new Map(source.state.sessions);
      source.state.sessions.set('stream-1', makeSession('stream-1', { title: 'Trimmed', turnCount: 1, isPartial: true }));
      source.notify();
    });
    expect(latestSession?.dialogTurns).toHaveLength(1);
    expect(source.state.sessions.get('stream-1')?.dialogTurns).toHaveLength(1);

    // Stage-2 metadata-only eviction: view clears its local projection, FlowChatStore keeps metadata.
    await act(async () => {
      source.state.sessions = new Map(source.state.sessions);
      source.state.sessions.set('stream-1', makeSession('stream-1', { title: 'Evicted', turnCount: 0, historyState: 'metadata-only' }));
      source.notify();
    });
    expect(latestSession).toBeNull();
    expect(source.state.sessions.get('stream-1')?.historyState).toBe('metadata-only');

    // Restore hydrated session, reactivate, then test surface switch + deletion while inactive.
    await act(async () => {
      source.state.sessions = new Map(source.state.sessions);
      source.state.sessions.set('stream-1', makeSession('stream-1', { title: 'Restored', turnCount: 2 }));
      source.notify();
    });
    await act(async () => root.render(
      <ConversationViewProvider scope={scope} isActive={true}><Probe /></ConversationViewProvider>,
    ));
    expect(latestSession?.title).toBe('Restored');

    await act(async () => root.render(
      <ConversationViewProvider scope={scope} isActive={false}><Probe /></ConversationViewProvider>,
    ));
    await act(async () => {
      activateSurface('peer-remote');
    });
    expect(latestSession).toBeNull();
    expect(source.state.sessions.has('stream-1')).toBe(true);

    // Return to local surface, reactivate, deactivate, then delete session from store.
    await act(async () => {
      activateSurface(LOCAL_SURFACE_ID);
    });
    await act(async () => root.render(
      <ConversationViewProvider scope={scope} isActive={true}><Probe /></ConversationViewProvider>,
    ));
    expect(latestSession?.title).toBe('Restored');

    await act(async () => root.render(
      <ConversationViewProvider scope={scope} isActive={false}><Probe /></ConversationViewProvider>,
    ));
    await act(async () => {
      source.state.sessions = new Map();
      source.notify();
    });
    expect(latestSession).toBeNull();

    await act(async () => root.unmount());
    expect(source.listeners.size).toBe(0);
  });
});
