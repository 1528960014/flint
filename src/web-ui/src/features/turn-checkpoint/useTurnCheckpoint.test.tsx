// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTurnCheckpoint, type UseTurnCheckpointResult } from './useTurnCheckpoint';
import type { CheckpointSnapshot, RewindExecutionResult } from './types';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  session: null as Record<string, unknown> | null,
  relationship: { isBtw: false, isSubagent: false },
  executionState: 'idle',
  mutation: undefined as unknown,
  local: true,
  driver: 'local' as string,
  snapshot: {
    status: 'ready',
    checkpointsByTurn: {},
    capabilities: {},
  } as CheckpointSnapshot,
  loadCheckpoints: vi.fn(),
  truncateFromTurnIndex: vi.fn(),
  rewindToTurn: vi.fn(),
  markSessionTurnsRetired: vi.fn(),
  loadSessionHistory: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  emit: vi.fn(),
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) => (
      options ? `${key}:${JSON.stringify(options)}` : key
    ),
  }),
}));

vi.mock('@/flow_chat/store/FlowChatStore', () => ({
  flowChatStore: {
    getState: () => ({
      sessions: mocks.session ? new Map([['session-1', mocks.session]]) : new Map(),
    }),
    subscribeSelector: () => () => {},
    loadSessionHistory: mocks.loadSessionHistory,
  },
}));

vi.mock('@/flow_chat/hooks/useSessionStateMachine', () => ({
  useSessionStateMachine: () => ({ sessionId: 'session-1', currentState: mocks.executionState }),
}));

vi.mock('@/flow_chat/state-machine', () => ({
  SessionExecutionState: { IDLE: 'idle', RUNNING: 'running' },
  stateMachineManager: { getCurrentState: () => mocks.executionState },
}));

vi.mock('@/flow_chat/store/sessionMutationStore', () => ({
  useSessionMutationStore: (selector: (state: { mutations: Map<string, unknown> }) => unknown) => (
    selector({ mutations: mocks.mutation ? new Map([['session-1', mocks.mutation]]) : new Map() })
  ),
  markSessionTurnsRetired: mocks.markSessionTurnsRetired,
}));

vi.mock('@/flow_chat/utils/sessionMetadata', () => ({
  resolveSessionRelationship: () => mocks.relationship,
}));

vi.mock('@/flow_chat/utils/sessionWorkspace', () => ({
  isLocalWorkspaceSession: () => mocks.local,
}));

vi.mock('@/flow_chat/session-drivers/resolve', () => ({
  resolveSessionDriverId: () => mocks.driver,
}));

vi.mock('@/infrastructure/event-bus', () => ({
  globalEventBus: { emit: mocks.emit },
}));

vi.mock('@/shared/notification-system', () => ({
  notificationService: { success: mocks.notifySuccess, error: mocks.notifyError },
}));

vi.mock('@/shared/utils/logger', () => ({
  createLogger: () => ({ error: vi.fn() }),
}));

vi.mock('./checkpointApi', () => ({
  checkpointApi: { rewindToTurn: mocks.rewindToTurn },
  CheckpointUnsupportedError: class CheckpointUnsupportedError extends Error {},
}));

vi.mock('./useCheckpointStore', () => ({
  EMPTY_CHECKPOINT_SNAPSHOT: {
    status: 'idle',
    checkpointsByTurn: {},
    capabilities: {},
  },
  useCheckpointStore: (selector: (state: {
    bySession: Record<string, CheckpointSnapshot>;
    loadCheckpoints: typeof mocks.loadCheckpoints;
    truncateFromTurnIndex: typeof mocks.truncateFromTurnIndex;
  }) => unknown) => selector({
    bySession: { 'session-1': mocks.snapshot },
    loadCheckpoints: mocks.loadCheckpoints,
    truncateFromTurnIndex: mocks.truncateFromTurnIndex,
  }),
}));

const baseSession = {
  sessionId: 'session-1',
  workspaceId: 'workspace-1',
  workspacePath: '/repo',
  dialogTurns: [
    { id: 'turn-1' },
    { id: 'turn-2' },
    { id: 'turn-3' },
  ],
  config: {},
};

let root: Root | null = null;

function renderHook(options: { sessionId?: string; turnId?: string; enabled?: boolean } = {}) {
  let result: UseTurnCheckpointResult | null = null;
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  function Probe() {
    result = useTurnCheckpoint({
      sessionId: options.sessionId ?? 'session-1',
      turnId: options.turnId ?? 'turn-2',
      enabled: options.enabled ?? true,
    });
    return null;
  }
  act(() => root?.render(<Probe />));
  return () => {
    if (!result) throw new Error('hook did not render');
    return result;
  };
}

beforeEach(() => {
  mocks.session = { ...baseSession };
  mocks.relationship = { isBtw: false, isSubagent: false };
  mocks.executionState = 'idle';
  mocks.mutation = undefined;
  mocks.local = true;
  mocks.driver = 'local';
  mocks.snapshot = {
    status: 'ready',
    checkpointsByTurn: {
      'turn-2': {
        checkpointId: 'cp-2',
        sessionId: 'session-1',
        turnId: 'turn-2',
        turnIndex: 1,
        boundary: 'before_turn',
        capturedAtMs: 1,
        quality: 'exact',
      },
    },
    capabilities: { conversationOnlyRewind: true },
  };
  mocks.loadCheckpoints.mockReset();
  mocks.truncateFromTurnIndex.mockReset();
  mocks.rewindToTurn.mockReset();
  mocks.markSessionTurnsRetired.mockReset();
  mocks.loadSessionHistory.mockReset();
  mocks.notifySuccess.mockReset();
  mocks.notifyError.mockReset();
  mocks.emit.mockReset();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('useTurnCheckpoint', () => {
  it('computes the visible turn ordinal, checkpoint, and rewind count', () => {
    const getResult = renderHook();
    const result = getResult();
    expect(result.visible).toBe(true);
    expect(result.canRewind).toBe(true);
    expect(result.turnOrdinal).toBe(2);
    expect(result.turnsToRemove).toBe(2);
    expect(result.checkpoint?.checkpointId).toBe('cp-2');
    expect(result.conversationScopeSupported).toBe(true);
  });

  it('hides btw and subagent turns and blocks rewind for remote, dispatch, follow, and busy sessions', () => {
    mocks.relationship = { isBtw: true, isSubagent: false };
    expect(renderHook()().visible).toBe(false);

    act(() => root?.unmount());
    mocks.relationship = { isBtw: false, isSubagent: true };
    expect(renderHook()().visible).toBe(false);

    act(() => root?.unmount());
    mocks.relationship = { isBtw: false, isSubagent: false };
    mocks.local = false;
    expect(renderHook()().blockedReason).toBe('remote');

    act(() => root?.unmount());
    mocks.local = true;
    mocks.driver = 'dispatch';
    expect(renderHook()().blockedReason).toBe('dispatch');

    act(() => root?.unmount());
    mocks.driver = 'local';
    mocks.session = { ...baseSession, externalHistory: { mode: 'follow' } };
    expect(renderHook()().blockedReason).toBe('externalFollow');

    act(() => root?.unmount());
    mocks.session = { ...baseSession };
    mocks.mutation = { mutationId: 'm1' };
    expect(renderHook()().blockedReason).toBe('busy');

    act(() => root?.unmount());
    mocks.mutation = undefined;
    mocks.executionState = 'running';
    expect(renderHook()().blockedReason).toBe('sessionBusy');
  });

  it('does not probe checkpoint IPC when opened in a blocked session', () => {
    mocks.local = false;
    const getResult = renderHook();
    act(() => getResult().openDialog());
    expect(mocks.loadCheckpoints).not.toHaveBeenCalled();
  });

  it('loads checkpoints lazily when the dialog opens on an idle session', () => {
    mocks.snapshot = { ...mocks.snapshot, status: 'idle' };
    const getResult = renderHook();
    act(() => getResult().openDialog());
    expect(mocks.loadCheckpoints).toHaveBeenCalledWith(
      'session-1',
      { workspaceId: 'workspace-1', workspacePath: '/repo' },
      true,
    );
    expect(getResult().dialogOpen).toBe(true);
  });

  it('does not offer conversation-only rewind for a legacy turn and refreshes the ready index', () => {
    mocks.snapshot = { ...mocks.snapshot, checkpointsByTurn: {} };
    const getResult = renderHook();

    act(() => getResult().openDialog());

    expect(getResult().conversationScopeSupported).toBe(false);
    expect(getResult().canRewind).toBe(true);
    expect(mocks.loadCheckpoints).toHaveBeenCalledWith(
      'session-1', { workspaceId: 'workspace-1', workspacePath: '/repo' }, true,
    );
  });

  it('confirms a legacy rewind, removes the checkpoint, restores the prompt, and announces the new boundary', async () => {
    mocks.rewindToTurn.mockResolvedValue({
      transport: 'legacy',
      status: 'completed',
      retiredTurnIds: [],
      restoredFiles: ['src/a.ts'],
      composer: { kind: 'replace', text: 'redo prompt' },
      fromTurnIndex: 1,
    } satisfies RewindExecutionResult);
    const dispatchSpy = vi.spyOn(window, 'dispatchEvent');
    const result = renderHook()();

    await act(async () => {
      await result.confirmRewind('conversationAndWorkspace');
    });

    expect(mocks.rewindToTurn).toHaveBeenCalledWith({
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      workspacePath: '/repo',
      targetTurnId: 'turn-2',
      workspaceScope: 'conversationAndWorkspace',
    });
    expect(mocks.emit).toHaveBeenCalledWith('fill-chat-input', {
      content: 'redo prompt',
      contexts: [],
    });
    const rolledBack = dispatchSpy.mock.calls
      .map(([event]) => event)
      .find(event => event.type === 'flowchat:turns-rolled-back');
    expect(rolledBack?.detail).toEqual({ sessionId: 'session-1', fromTurnIndex: 1 });
    expect(mocks.notifySuccess).toHaveBeenCalledWith('turnCheckpoint.rewindSuccess');
  });

  it('marks retired turns and reloads history for the scoped checkpoint transport', async () => {
    mocks.rewindToTurn.mockResolvedValue({
      transport: 'checkpoint',
      status: 'completed',
      retiredTurnIds: ['turn-2', 'turn-3'],
      restoredFiles: [],
      composer: { kind: 'preserve' },
      boundaryStorageTurnIndex: 2,
    } satisfies RewindExecutionResult);
    const result = renderHook()();

    await act(async () => {
      await result.confirmRewind('conversation');
    });

    expect(mocks.markSessionTurnsRetired).toHaveBeenCalledWith('session-1', ['turn-2', 'turn-3']);
    expect(mocks.loadSessionHistory).toHaveBeenCalledWith('session-1', {
      deferFullHistoryUntilActive: true,
    });
    expect(mocks.truncateFromTurnIndex).toHaveBeenCalledWith('session-1', 2);
    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it('refuses to rewind when the session is no longer eligible', async () => {
    mocks.executionState = 'running';
    const getResult = renderHook();
    await act(async () => {
      await getResult().confirmRewind('conversationAndWorkspace');
    });
    expect(mocks.rewindToTurn).not.toHaveBeenCalled();
  });

  it('surfaces recovery_required without pretending the rewind completed', async () => {
    mocks.rewindToTurn.mockResolvedValue({
      status: 'recovery_required',
      mutationId: 'm1',
      affectedFiles: ['src/a.ts'],
      reason: 'unknown outcome',
    } satisfies RewindExecutionResult);
    const getResult = renderHook();

    await act(async () => {
      await getResult().confirmRewind('conversationAndWorkspace');
    });

    expect(getResult().error).toContain('turnCheckpoint.rewindRecoveryRequired');
    expect(mocks.notifyError).toHaveBeenCalled();
    expect(mocks.notifySuccess).not.toHaveBeenCalled();
    expect(mocks.loadSessionHistory).not.toHaveBeenCalled();
  });
});
