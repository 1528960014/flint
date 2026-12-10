import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonEventStream,
  SessionBackfillReconciler,
  type DesktopHostBridge,
  type RestoredSessionView,
  type SessionEventBackfillResult,
} from '@/daemon-sdk';
import { useChatInteractionStore } from '../stores/chatInteractionStore';
import { useChatStreamStore } from '../stores/chatStreamStore';
import {
  executeScopedRewind,
  respondToPermission,
  sendChatMessage,
  type ChatSdkLike,
} from './chatActions';
import { ChatStreamCoordinator } from './streamCoordinator';

function createEventBusBridge() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const bridge = {
    transport: {
      listen(event: string, listener: (payload: unknown) => void) {
        let bucket = listeners.get(event);
        if (!bucket) {
          bucket = new Set();
          listeners.set(event, bucket);
        }
        bucket.add(listener);
        return () => bucket?.delete(listener);
      },
    },
  } as unknown as DesktopHostBridge;

  const emit = (event: string, payload: unknown) => {
    for (const listener of [...(listeners.get(event) ?? [])]) {
      listener(payload);
    }
  };
  return { bridge, emit, listeners };
}

describe('ChatStreamCoordinator & chatActions (real Rust wire protocol, lifecycle & eviction)', () => {
  beforeEach(() => {
    useChatStreamStore.getState().resetAll();
    useChatInteractionStore.getState().resetAll();
  });

  it('routes real Rust agentic://text-chunk thinking + isThinkingEnd and assistant text separately and evicts pool on completion', () => {
    const { bridge, emit } = createEventBusBridge();
    const events = new DaemonEventStream({ getBridge: () => bridge, initialState: 'ready' });
    events.attach();
    const coordinator = new ChatStreamCoordinator({ events });
    const release = coordinator.start();

    // Matches kernel.rs:1181 `agentic://dialog-turn-started`
    emit('agentic://dialog-turn-started', {
      sessionId: 's1',
      turnId: 'turn-1',
      turnIndex: 0,
      userInput: 'Explain this Rust error',
      originalUserInput: 'Explain this Rust error',
    });

    // Matches kernel.rs:1271 `StreamEvent::ReasoningDelta`
    emit('agentic://text-chunk', {
      sessionId: 's1',
      turnId: 'turn-1',
      roundId: 'round-1',
      text: 'Checking borrow lifetime...',
      contentType: 'thinking',
      isThinkingEnd: false,
      subagentParentInfo: null,
    });

    // Matches kernel.rs:1285 `StreamEvent::ReasoningPartDone` (empty text + isThinkingEnd: true)
    emit('agentic://text-chunk', {
      sessionId: 's1',
      turnId: 'turn-1',
      roundId: 'round-1',
      text: '',
      contentType: 'thinking',
      isThinkingEnd: true,
      subagentParentInfo: null,
    });

    const thinkingItem = useChatStreamStore.getState().itemsById['round-1:thinking'];
    expect(thinkingItem).toMatchObject({
      kind: 'thinking',
      text: 'Checking borrow lifetime...',
      status: 'completed',
    });
    // Completed thinking segment is evicted from the buffer pool immediately after flush.
    expect(coordinator.getBufferedTextCount()).toBe(0);

    // Matches kernel.rs:1254 `StreamEvent::TextDelta`
    emit('agentic://text-chunk', {
      sessionId: 's1',
      turnId: 'turn-1',
      roundId: 'round-1',
      text: 'Here is the fix.',
      subagentParentInfo: null,
    });

    // Matches kernel.rs:1548 `agentic://token-usage-updated`
    emit('agentic://token-usage-updated', {
      sessionId: 's1',
      turnId: 'turn-1',
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
      maxContextTokens: 200_000,
      cachedTokens: 400,
      isSubagent: false,
    });

    // Matches frontend_projection.rs:257 `agentic://dialog-turn-completed`
    emit('agentic://dialog-turn-completed', {
      sessionId: 's1',
      turnId: 'turn-1',
      durationMs: 820,
      success: true,
    });

    const state = useChatStreamStore.getState();
    expect(state.itemsById['turn-1:user']?.text).toBe('Explain this Rust error');
    expect(state.itemsById['round-1:assistant_text']).toMatchObject({
      kind: 'assistant_text',
      text: 'Here is the fix.',
      status: 'completed',
    });
    expect(state.sessionsById['s1']?.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 300,
      cachedTokens: 400,
      contextLimit: 200_000,
    });
    expect(coordinator.getBufferedTextCount()).toBe(0);

    release();
    events.detach();
  });

  it('unwraps nested Rust payload.toolEvent with snake_case fields across Started/Progress/Completed/Failed/Rejected', () => {
    const { bridge, emit } = createEventBusBridge();
    const events = new DaemonEventStream({ getBridge: () => bridge, initialState: 'ready' });
    events.attach();
    const coordinator = new ChatStreamCoordinator({ events });
    const release = coordinator.start();

    // 1. Started (deferred tool with effective_tool_name) — matches kernel.rs:1358
    emit('agentic://tool-event', {
      sessionId: 's1',
      turnId: 't1',
      roundId: 'r1',
      toolEvent: {
        event_type: 'Started',
        tool_id: 'call-1',
        tool_name: 'CallDeferredTool',
        effective_tool_name: 'Read',
        params: { file_path: 'src/lib.rs' },
      },
      subagentParentInfo: null,
    });
    coordinator.flushNow();

    expect(useChatStreamStore.getState().itemsById['r1:tool:call-1']).toMatchObject({
      kind: 'tool_call',
      toolCallId: 'call-1',
      toolName: 'Read',
      status: 'streaming',
      toolInput: { file_path: 'src/lib.rs' },
    });

    // 2. Progress — matches kernel.rs:1392
    emit('agentic://tool-event', {
      sessionId: 's1',
      turnId: 't1',
      roundId: 'r1',
      toolEvent: {
        event_type: 'Progress',
        tool_id: 'call-1',
        tool_name: 'CallDeferredTool',
        effective_tool_name: 'Read',
        message: 'Reading 120 lines',
        percentage: 50,
      },
    });
    coordinator.flushNow();
    expect(useChatStreamStore.getState().itemsById['r1:tool:call-1']?.text).toBe('Reading 120 lines');

    // 3. Completed — matches kernel.rs:1513
    emit('agentic://tool-event', {
      sessionId: 's1',
      turnId: 't1',
      roundId: 'r1',
      toolEvent: {
        event_type: 'Completed',
        tool_id: 'call-1',
        tool_name: 'CallDeferredTool',
        effective_tool_name: 'Read',
        result: { output: 'fn main() {}' },
        result_for_assistant: 'fn main() {}',
        duration_ms: 42,
      },
    });
    expect(useChatStreamStore.getState().itemsById['r1:tool:call-1']).toMatchObject({
      status: 'completed',
      toolOutput: { output: 'fn main() {}' },
      durationMs: 42,
    });

    // 4. Failed — matches kernel.rs:1504
    emit('agentic://tool-event', {
      sessionId: 's1',
      turnId: 't1',
      roundId: 'r1',
      toolEvent: {
        event_type: 'Failed',
        tool_id: 'call-2',
        tool_name: 'ExecCommand',
        effective_tool_name: null,
        error: 'Command exited with 1',
        duration_ms: 190,
      },
    });
    expect(useChatStreamStore.getState().itemsById['r1:tool:call-2']).toMatchObject({
      toolName: 'ExecCommand',
      status: 'failed',
      toolOutput: 'Command exited with 1',
      text: 'Command exited with 1',
      durationMs: 190,
    });

    // 5. Rejected -> cancelled — matches kernel.rs:1496
    emit('agentic://tool-event', {
      sessionId: 's1',
      turnId: 't1',
      roundId: 'r1',
      toolEvent: {
        event_type: 'Rejected',
        tool_id: 'call-3',
        tool_name: 'Write',
        effective_tool_name: null,
        reason: 'User denied permission',
      },
    });
    expect(useChatStreamStore.getState().itemsById['r1:tool:call-3']).toMatchObject({
      toolName: 'Write',
      status: 'cancelled',
      toolOutput: 'User denied permission',
    });

    release();
    events.detach();
  });

  it('continues streaming normally across start -> stop -> start lifecycle cycles', () => {
    const { bridge, emit } = createEventBusBridge();
    const events = new DaemonEventStream({ getBridge: () => bridge, initialState: 'ready' });
    events.attach();
    const coordinator = new ChatStreamCoordinator({ events });

    const releaseFirst = coordinator.start();
    emit('agentic://text-chunk', {
      sessionId: 's1',
      turnId: 't1',
      roundId: 'r1',
      text: 'first-cycle',
    });
    coordinator.flushNow();
    expect(useChatStreamStore.getState().itemsById['r1:assistant_text']?.text).toBe('first-cycle');

    // Stop disposes scheduler & clears listeners
    releaseFirst();

    // Restart must re-arm scheduler and re-subscribe listeners cleanly
    const releaseSecond = coordinator.start();
    emit('agentic://text-chunk', {
      sessionId: 's1',
      turnId: 't2',
      roundId: 'r2',
      text: 'second-cycle',
    });
    coordinator.flushNow();
    expect(useChatStreamStore.getState().itemsById['r2:assistant_text']?.text).toBe('second-cycle');

    releaseSecond();
    events.detach();
  });

  it('replays delta backfill and syncs pending permissions after reconnect', async () => {
    const events = new DaemonEventStream({ getBridge: () => null, initialState: 'ready' });
    const legacySnapshot = { sessionId: 's1', pendingPermissions: [
      { requestId: 'p1', sessionId: 's1', toolName: 'shell', command: 'git status' },
    ] };
    const backfill = new SessionBackfillReconciler({
      loadEventBackfill: vi.fn(
        async (): Promise<SessionEventBackfillResult> => ({
          kind: 'delta',
          streamId: 'stream-1',
          cursor: 10,
          events: [
            {
              eventName: 'agentic://text-chunk',
              payload: { turnId: 't1', roundId: 'r1', itemId: 'm1', text: 'Recovered chunk' },
              cursor: 10,
            },
          ],
          interactionSnapshot: legacySnapshot,
        }),
      ),
      restoreView: vi.fn(
        async (sessionId: string): Promise<RestoredSessionView> => ({
          sessionId,
          turns: [],
        }),
      ),
    });

    const coordinator = new ChatStreamCoordinator({ events, backfill });
    coordinator.start();

    coordinator.handleEvent('agentic://dialog-turn-started', {
      sessionId: 's1',
      turnId: 't1',
      streamId: 'stream-1',
      cursor: 5,
      userInput: 'Check repo',
    });

    await coordinator.reconcileSession('s1');

    expect(useChatStreamStore.getState().itemsById['m1']?.text).toBe('Recovered chunk');
    expect(useChatStreamStore.getState().sessionsById['s1']?.cursor).toBe(10);
    expect(useChatInteractionStore.getState().pendingPermissionsById['p1']?.toolName).toBe('shell');

    coordinator.stop();
  });

  it('handles permission approval decisions and Scoped Rewind via chatActions', async () => {
    const confirmTool = vi.fn(async () => ({ success: true, resolved: true, requestId: 'perm-9' }));
    const result = { status: 'completed', sessionId: 's1', retiredTurnIds: ['server-t1', 'server-t2'], restoredFiles: [], composer: { kind: 'replace', text: 'Run tests' }, workspaceCheckpointTruncated: true };
    const rewindToTurn = vi.fn(async () => result);
    const startTurn = vi.fn(async (_request: { turnId: string }) => ({ success: true, message: 'admitted' }));

    const mockSdk = {
      chat: {
        confirmTool,
        rewindToTurn,
        startTurn,
      },
      sessions: {},
      workspace: {},
      git: {},
    } as unknown as ChatSdkLike;

    const sent = await sendChatMessage({ sessionId: 's1', content: 'Run tests' }, mockSdk);
    const turnId = startTurn.mock.calls[0]![0].turnId;
    expect(sent?.turnId).toBe(turnId);
    expect(useChatStreamStore.getState().sessionsById['s1']?.turnIds).toEqual([turnId]);
    result.retiredTurnIds = [turnId, 'server-t2'];

    const perm = {
      requestId: 'perm-9',
      sessionId: 's1',
      toolName: 'run_command',
      commandPreview: 'pnpm test',
      createdAt: 1,
    };
    useChatInteractionStore.getState().enqueuePermission(perm);
    await respondToPermission(perm, 'allow_always', mockSdk);
    expect(confirmTool).toHaveBeenCalledWith({
      sessionId: 's1',
      requestId: 'perm-9',
      approved: true,
      always: true,
    });
    expect(useChatInteractionStore.getState().pendingPermissionsById['perm-9']).toBeUndefined();

    useChatStreamStore.getState().ensureTurn({ sessionId: 's1', turnId: 'server-t2', userText: 'Next' });
    const request = { sessionId: 's1', targetTurnId: turnId, targetTurnIndex: 0, workspacePath: '/work', rewindMode: 'conversation_only' } as const;
    expect(await executeScopedRewind(request, mockSdk)).toEqual(result);
    expect(rewindToTurn).toHaveBeenCalledWith(request);
    expect(useChatStreamStore.getState().sessionsById['s1']?.turnIds).toEqual([]);
    expect(useChatInteractionStore.getState().draftsBySession.s1?.text).toBe('Run tests');
    expect(useChatInteractionStore.getState().rewindTarget).toBeNull();
  });

  it('forwards image attachments via kernel-compatible imageContexts and folds non-image files into userInput without silent drop', async () => {
    const startTurn = vi.fn(async () => ({ success: true, message: 'admitted' }));
    const mockSdk = {
      chat: { startTurn },
      sessions: {},
      workspace: {},
      git: {},
    } as unknown as ChatSdkLike;

    await sendChatMessage(
      {
        sessionId: 's1',
        content: 'Inspect these artifacts',
        attachmentPaths: [
          'C:/repo/shot.png',
          'data:image/png;base64,iVBORw0KGgo=',
          'C:/repo/README.md',
        ],
      },
      mockSdk,
    );

    expect(startTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        originalUserInput: 'Inspect these artifacts',
        userInput: expect.stringContaining('C:/repo/README.md'),
        imageContexts: [
          { imagePath: 'C:/repo/shot.png' },
          { dataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
        ],
      }),
    );
    const callArg = (startTurn.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(callArg?.attachments).toBeUndefined();
  });
});
