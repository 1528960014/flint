import { describe, expect, it, vi } from 'vitest';
import {
  DaemonEventStream,
  DaemonRpcClient,
  DaemonSdkError,
  SessionBackfillReconciler,
  createDaemonSdk,
  normalizeDaemonError,
  type DesktopHostBridge,
  type RestoredSessionView,
  type SessionEventBackfillResult,
} from './index';

function createMockBridge(
  invokeImpl: (command: string, args?: Record<string, unknown> | Uint8Array) => Promise<unknown>,
) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();

  const bridge: DesktopHostBridge = {
    host: 'electron',
    protocolVersion: 1,
    platform: 'win32',
    transport: {
      invoke: invokeImpl as DesktopHostBridge['transport']['invoke'],
      listen(event, listener) {
        let bucket = listeners.get(event);
        if (!bucket) {
          bucket = new Set();
          listeners.set(event, bucket);
        }
        bucket.add(listener);
        return () => {
          bucket?.delete(listener);
        };
      },
      emit: vi.fn(async () => {}),
      emitTo: vi.fn(async () => {}),
    },
    dialog: {
      open: vi.fn(async () => null),
      save: vi.fn(async () => null),
      message: vi.fn(async () => {}),
    },
    path: {
      homeDir: vi.fn(async () => '/home'),
      downloadDir: vi.fn(async () => '/downloads'),
      appDataDir: vi.fn(async () => '/appdata'),
      join: vi.fn(async (...parts: string[]) => parts.join('/')),
    },
    opener: {
      openUrl: vi.fn(async () => {}),
      openPath: vi.fn(async () => {}),
    },
    fs: {
      readFile: vi.fn(async () => new Uint8Array()),
      writeFile: vi.fn(async () => {}),
      writeTextFile: vi.fn(async () => {}),
      exists: vi.fn(async () => false),
      mkdir: vi.fn(async () => {}),
      readDir: vi.fn(async () => []),
    },
    clipboard: {
      readText: vi.fn(async () => ''),
      writeText: vi.fn(async () => {}),
    },
    window: {
      label: 'main',
      supportsNativeControls: true,
      show: vi.fn(async () => {}),
      setFocus: vi.fn(async () => {}),
      minimize: vi.fn(async () => {}),
      maximize: vi.fn(async () => {}),
      unmaximize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      isVisible: vi.fn(async () => true),
      isMinimized: vi.fn(async () => false),
      isMaximized: vi.fn(async () => false),
      isFullscreen: vi.fn(async () => false),
      scaleFactor: vi.fn(async () => 1),
      startDragging: vi.fn(async () => {}),
      setZoom: vi.fn(async () => {}),
      getGeometry: vi.fn(async () => ({
        x: 0,
        y: 0,
        innerWidth: 1200,
        innerHeight: 800,
        outerWidth: 1200,
        outerHeight: 800,
        scaleFactor: 1,
        isMaximized: false,
      })),
      center: vi.fn(async () => {}),
      closeWindowByLabel: vi.fn(async () => true),
      focusWindowByLabel: vi.fn(async () => true),
      listOpenWindows: vi.fn(async () => []),
      snapWindowToCorner: vi.fn(async () => true),
      getPathForFile: vi.fn(() => ''),
      onResized: vi.fn(() => () => {}),
      onFocusChanged: vi.fn(() => () => {}),
      onDragDropEvent: vi.fn(() => () => {}),
    },
    log: {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };

  const emitHostEvent = (event: string, payload: unknown) => {
    for (const listener of [...(listeners.get(event) ?? [])]) {
      listener(payload);
    }
  };

  return { bridge, emitHostEvent };
}

describe('daemon-sdk transport reliability & domain clients', () => {
  it('queues idempotent reads during recovering and rejects non-idempotent writes immediately', async () => {
    const invoke = vi.fn(async (cmd: string) => ({ ok: cmd }));
    const { bridge, emitHostEvent } = createMockBridge(invoke);
    const events = new DaemonEventStream({ getBridge: () => bridge, initialState: 'recovering' });
    events.attach();
    const rpc = new DaemonRpcClient({ getBridge: () => bridge, eventStream: events });

    // Non-idempotent write fails immediately with DISCONNECTED
    await expect(
      rpc.invoke('delete_session', { sessionId: 's-1' }, { idempotent: false }),
    ).rejects.toMatchObject({ kind: 'DISCONNECTED', command: 'delete_session' });
    expect(invoke).not.toHaveBeenCalled();

    // Idempotent read queues until daemon becomes ready
    const readPromise = rpc.invoke<{ ok: string }>(
      'list_sessions',
      undefined,
      { idempotent: true },
    );
    expect(rpc.getQueuedReadCount()).toBe(1);

    emitHostEvent('flint://daemon-status', { state: 'ready', detail: null, attempt: 1 });
    await expect(readPromise).resolves.toEqual({ ok: 'list_sessions' });
    expect(rpc.getQueuedReadCount()).toBe(0);

    rpc.dispose();
    events.detach();
  });

  it('can probe liveness after disconnection without permitting writes', async () => {
    const { bridge } = createMockBridge(async () => ({ pong: true }));
    const events = new DaemonEventStream({ getBridge: () => bridge, initialState: 'disconnected' });
    const rpc = new DaemonRpcClient({ getBridge: () => bridge, eventStream: events });
    await expect(createDaemonSdk(rpc, events).system.ping()).resolves.toMatchObject({ pong: true });
    await expect(rpc.invoke('write_file_content')).rejects.toMatchObject({ kind: 'DISCONNECTED' });
    rpc.dispose();
  });

  it('keeps status/lag listeners until the last owner releases and preserves wire fields', () => {
    const { bridge, emitHostEvent } = createMockBridge(async () => {});
    const events = new DaemonEventStream({ getBridge: () => bridge });
    const release1 = events.attach();
    const release2 = events.attach();
    const lag = vi.fn();
    events.onLagged(lag);
    release1();
    release1();
    emitHostEvent('flint://event-stream-lagged', { droppedCount: 17, reason: 'broadcast_lag' });
    expect(lag).toHaveBeenCalledWith({ droppedCount: 17, dropped: 17, reason: 'broadcast_lag' });
    emitHostEvent('flint://daemon-status', { state: 'stopped', attempt: 0, quitting: true });
    expect(events.getLastStatusDetail()?.quitting).toBe(true);
    release2();
    emitHostEvent('flint://event-stream-lagged', { dropped: 1 });
    expect(lag).toHaveBeenCalledTimes(1);
  });

  it('enforces AbortSignal cancellation and request timeout', async () => {
    const neverResolving = vi.fn(() => new Promise(() => {}));
    const { bridge } = createMockBridge(neverResolving);
    const events = new DaemonEventStream({ getBridge: () => bridge, initialState: 'ready' });
    const rpc = new DaemonRpcClient({ getBridge: () => bridge, eventStream: events });

    const controller = new AbortController();
    const abortedCall = rpc.invoke('list_sessions', undefined, {
      idempotent: true,
      signal: controller.signal,
    });
    controller.abort();
    await expect(abortedCall).rejects.toMatchObject({ kind: 'ABORTED', quiet: true });

    await expect(
      rpc.invoke('daemon_ping', undefined, { timeoutMs: 25, idempotent: true }),
    ).rejects.toMatchObject({ kind: 'TIMEOUT', command: 'daemon_ping' });

    rpc.dispose();
  });

  it('normalizes JSON-RPC errors and marks expected missing config paths as quiet', () => {
    const notFound = normalizeDaemonError('unknown_cmd', { code: -32601, message: 'Method not found' });
    expect(notFound).toBeInstanceOf(DaemonSdkError);
    expect(notFound.kind).toBe('METHOD_NOT_FOUND');
    expect(notFound.quiet).toBe(false);
    expect(notFound.message).toBe('Method not found');
    expect(normalizeDaemonError('read_file_content', new Error("flint-daemon response for 'read_file_content' exceeded maximum line size (123 bytes)")).kind).toBe('OVERSIZED_FRAME');

    const quietCfg = normalizeDaemonError('get_config', new Error('Config path not found: app.foo'));
    expect(quietCfg.kind).toBe('RPC_ERROR');
    expect(quietCfg.quiet).toBe(true);

    const oversized = normalizeDaemonError('read_file_content', new Error('Frame exceeds 64 MiB limit'));
    expect(oversized.kind).toBe('OVERSIZED_FRAME');
  });

  it('replays delta events and falls back to snapshotRequired via SessionBackfillReconciler', async () => {
    let mode: 'delta' | 'snapshot' = 'delta';
    const appliedDeltas: number[] = [];
    const appliedSnapshots: string[] = [];

    const transport = {
      loadEventBackfill: vi.fn(async (): Promise<SessionEventBackfillResult> => {
        if (mode === 'delta') {
          return {
            kind: 'delta',
            streamId: 'stream-1',
            cursor: 15,
            events: [
              { eventName: 'agentic://text-chunk', payload: { text: 'hello' }, cursor: 14 },
              { eventName: 'agentic://text-chunk', payload: { text: ' world' }, cursor: 15 },
            ],
            interactionSnapshot: { sessionId: 'sess-1', permissions: { revision: 0, requests: [] } },
          };
        }
        return { kind: 'snapshotRequired', reason: 'journal_evicted' };
      }),
      restoreView: vi.fn(
        async (sessionId: string): Promise<RestoredSessionView> => ({
          sessionId,
          streamId: 'stream-2',
          cursor: 42,
          turns: [],
        }),
      ),
    };

    const reconciler = new SessionBackfillReconciler(transport);
    const callbacks = {
      getWatermark: () => ({ streamId: 'stream-1', cursor: 12 }),
      applyDelta: (_sid: string, payload: { cursor: number }) => {
        appliedDeltas.push(payload.cursor);
      },
      applySnapshot: (sid: string) => {
        appliedSnapshots.push(sid);
      },
    };

    const deltaOutcome = await reconciler.reconcile('sess-1', callbacks);
    expect(deltaOutcome).toEqual({ kind: 'delta', streamId: 'stream-1', cursor: 15, eventCount: 2 });
    expect(appliedDeltas).toEqual([15]);

    mode = 'snapshot';
    const snapOutcome = await reconciler.reconcile('sess-1', callbacks);
    expect(snapOutcome).toEqual({ kind: 'snapshot', streamId: 'stream-2', cursor: 42 });
    expect(appliedSnapshots).toEqual(['sess-1']);
  });

  it('maps raw Spark metadata and compiled_html; opens a host-local PiP with appId even when daemon readiness is lost', async () => {
    const wire = { id: 'timer', name: 'Timer', display_name: 'Focus', version: 3, updated_at: 77 };
    const calls: Array<{ cmd: string; args: unknown }> = [];
    let fail = false;
    const { bridge } = createMockBridge(async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'flint_spark_list') return fail ? { sparks: [] } : [wire];
      if (cmd === 'flint_spark_get') return { ...wire, compiled_html: '<main>Timer</main>' };
      if (cmd === 'flint_spark_pip_open' && !fail) return null;
      throw new Error('Window did not load');
    });
    const events = new DaemonEventStream({ getBridge: () => bridge, initialState: 'ready' });
    const rpc = new DaemonRpcClient({ getBridge: () => bridge, eventStream: events });
    const sdk = createDaemonSdk(rpc, events);
    try {
      expect(await sdk.sparks.list()).toMatchObject([{ id: 'timer', sparkId: 'timer', name: 'Focus', version: '3', updatedAt: 77 }]);
      expect(await sdk.sparks.get({ appId: 'timer' })).toMatchObject({ sparkId: 'timer', compiledHtml: '<main>Timer</main>' });
      expect(calls.at(-1)).toEqual({ cmd: 'flint_spark_get', args: { appId: 'timer' } });
      fail = true;
      await expect(sdk.sparks.list()).rejects.toThrow('expected an array');
      const offlineEvents = new DaemonEventStream({ getBridge: () => bridge, initialState: 'disconnected' });
      const offlineRpc = new DaemonRpcClient({ getBridge: () => bridge, eventStream: offlineEvents });
      try {
        const offline = createDaemonSdk(offlineRpc, offlineEvents);
        await expect(offline.sparks.openPip('timer')).rejects.toThrow('Window did not load');
        fail = false;
        await offline.sparks.openPip('timer');
        expect(calls.at(-1)).toEqual({ cmd: 'flint_spark_pip_open', args: { appId: 'timer' } });
      } finally {
        offlineRpc.dispose();
      }
    } finally {
      rpc.dispose();
    }
  });

  it('wires all 10 domain clients with expected command names and request wrappers', async () => {
    const calls: Array<{ cmd: string; args?: unknown }> = [];
    const { bridge } = createMockBridge(async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'list_sessions') return [];
      if (cmd === 'flint_spark_get') return { id: 'spark-demo', compiled_html: '<main></main>' };
      if (cmd === 'flint_super_agent_overview') return { missions: [], workers: [], pendingApprovals: [], activeAlerts: [] };
      if (cmd === 'daemon_ping') return { pong: true };
      return {};
    });
    const events = new DaemonEventStream({ getBridge: () => bridge, initialState: 'ready' });
    const rpc = new DaemonRpcClient({ getBridge: () => bridge, eventStream: events });
    const sdk = createDaemonSdk(rpc, events);

    await sdk.system.ping();
    await sdk.config.get({ path: 'app.language', skipRetryOnNotFound: true });
    await sdk.workspace.getOpened();
    await sdk.sessions.list('/repo');
    await sdk.chat.getModelConfigs();
    await sdk.acp.getAuthStatus();
    await sdk.git.isRepository('/repo');
    await sdk.terminal.list();
    await sdk.superAgent.getOverview();
    await sdk.sparks.get({ appId: 'spark-demo' });

    expect(calls.map(c => c.cmd)).toEqual([
      'daemon_ping',
      'get_config',
      'get_opened_workspaces',
      'list_sessions',
      'get_model_configs',
      'flint_agy_auth_status',
      'git_is_repository',
      'terminal_list',
      'flint_super_agent_overview',
      'flint_spark_get',
    ]);
    expect(calls[1]?.args).toEqual({
      request: { path: 'app.language', skipRetryOnNotFound: true },
    });
    expect(calls[9]?.args).toEqual({ appId: 'spark-demo' });

    rpc.dispose();
  });

  it('normalizes real flint-daemon RPC payloads for start_dialog_turn, create_session, search_session_content, confirm_tool, and update_session_mode', async () => {
    const calls: Array<{ cmd: string; args?: unknown }> = [];
    const { bridge } = createMockBridge(async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'start_dialog_turn') {
        return { success: true, message: 'Dialog turn started (flint-kernel)' };
      }
      if (cmd === 'create_session') {
        return { sessionId: 'sess-real', sessionName: '新建会话', createdAt: 100 };
      }
      if (cmd === 'search_session_content') {
        return {
          hits: [
            {
              sessionId: 'sess-real',
              sessionTitle: '新建会话',
              snippet: '命中片段',
              updatedAtMs: 200,
              score: 90,
            },
          ],
          truncated: false,
        };
      }
      return { success: true };
    });
    const events = new DaemonEventStream({ getBridge: () => bridge, initialState: 'ready' });
    const rpc = new DaemonRpcClient({ getBridge: () => bridge, eventStream: events });
    const sdk = createDaemonSdk(rpc, events);

    const turnRes = await sdk.chat.startTurn({
      sessionId: 'sess-real',
      userInput: '你好 Flint',
      turnId: 'opt-123',
      workspacePath: '/repo/flint',
      agentType: 'agent',
    });
    expect(turnRes).toEqual({ success: true, message: 'Dialog turn started (flint-kernel)' });
    expect(calls[0]?.args).toMatchObject({
      request: {
        sessionId: 'sess-real',
        userInput: '你好 Flint',
        turnId: 'opt-123',
        agentType: 'agent',
        workspacePath: '/repo/flint',
      },
    });

    await sdk.chat.confirmTool({
      sessionId: 'sess-real',
      requestId: 'req-1',
      approved: true,
      always: true,
    });
    expect(calls[1]?.args).toMatchObject({ request: { requestId: 'req-1', always: true } });

    await sdk.chat.updateSessionMode('sess-real', 'plan');
    expect(calls[2]?.args).toEqual({ sessionId: 'sess-real', modeId: 'plan' });

    const created = await sdk.sessions.create({
      workspacePath: '/repo/flint',
      title: '架构评审',
      modelId: 'glm-5',
    });
    expect(created.sessionId).toBe('sess-real');
    expect(calls[3]?.args).toMatchObject({
      request: { sessionName: '架构评审', config: { modelName: 'glm-5' } },
    });

    const { hits } = await sdk.sessions.searchContent('命中');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      sessionId: 'sess-real',
      title: '新建会话',
      snippet: '命中片段',
      updatedAt: 200,
    });

    rpc.dispose();
  });

  it('normalizes Rust wire payloads for git, workspace directory children, superAgent overview, sessions state/seconds, and terminal sessionId', async () => {
    const calls: Array<{ cmd: string; args?: unknown }> = [];
    const { bridge } = createMockBridge(async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'git_get_status') {
        return {
          current_branch: 'feat/phase4b',
          ahead: 2,
          behind: 1,
          staged: [{ path: 'src/a.ts', status: 'M' }],
          unstaged: [{ path: 'src/b.ts', status: 'M' }],
          untracked: ['src/new.ts'],
          conflicts: [],
        };
      }
      if (cmd === 'git_add_files') return { success: true, error: null, output: '', data: {}, duration: 1 };
      if (cmd === 'git_get_commits') {
        return [
          {
            hash: 'abcdef1234567890',
            short_hash: 'abcdef1',
            message: 'fix: align wire protocol',
            author: 'Flint',
            author_email: 'flint@local',
            date: '2026-12-09T00:00:00Z',
            parents: [],
          },
        ];
      }
      if (cmd === 'get_directory_children_paginated') {
        return {
          children: [
            { path: '/repo/src', name: 'src', isDirectory: true, lastModified: 1700000000000 },
          ],
          total: 1,
          hasMore: false,
          offset: 0,
          limit: 100,
        };
      }
      if (cmd === 'flint_super_agent_overview') {
        return {
          missions: [{ id: 'm1', title: 'Audit', status: 'running', leadAssistantId: 'a1' }],
          workers: [{ id: 'w1', status: 'running', templateId: 'coder' }],
          pendingApprovals: [{ id: 'ap1', title: 'Merge patch', status: 'pending' }],
          activeAlerts: [{ id: 'al1', kind: 'stalled_worker', title: 'Stalled', summary: '10m' }],
        };
      }
      if (cmd === 'list_sessions') {
        return [
          {
            sessionId: 's-sec',
            sessionName: 'Unix Seconds',
            state: 'Idle',
            createdAt: 1_700_000_000,
            lastActiveAt: 1_700_000_500,
          },
          {
            sessionId: 's-proc',
            sessionName: 'Busy Session',
            state: 'Processing',
            createdAt: 1_700_000_000_000,
          },
        ];
      }
      if (cmd === 'terminal_get_history') {
        return { data: 'ok\r\n' };
      }
      return undefined;
    });

    const events = new DaemonEventStream({ getBridge: () => bridge, initialState: 'ready' });
    const rpc = new DaemonRpcClient({ getBridge: () => bridge, eventStream: events });
    const sdk = createDaemonSdk(rpc, events);

    const status = await sdk.git.getStatus('/repo');
    expect(status.branch).toBe('feat/phase4b');
    expect(status.staged[0]).toMatchObject({ path: 'src/a.ts', staged: true });

    await sdk.git.addFiles('/repo', ['src/b.ts']);
    expect(calls.find(c => c.cmd === 'git_add_files')?.args).toEqual({
      repoPath: '/repo',
      files: ['src/b.ts'],
    });

    const commits = await sdk.git.getCommits('/repo', 20);
    expect(calls.find(c => c.cmd === 'git_get_commits')?.args).toEqual({
      repoPath: '/repo',
      maxCount: 20,
    });
    expect(commits[0]).toMatchObject({
      shortHash: 'abcdef1',
      subject: 'fix: align wire protocol',
    });
    expect(commits[0]?.timestamp).toBe(Date.parse('2026-12-09T00:00:00Z'));

    const dir = await sdk.workspace.listDirectoryChildren('/repo');
    expect(dir.entries[0]).toMatchObject({
      name: 'src',
      isDirectory: true,
      mtimeMs: 1700000000000,
    });

    const overview = await sdk.superAgent.getOverview();
    expect(overview.missions[0]?.missionId).toBe('m1');
    expect(overview.approvals).toHaveLength(1);
    expect(overview.pendingApprovals).toHaveLength(1);
    expect(overview.alerts[0]?.alertId).toBe('al1');
    expect(overview.activeAlerts?.[0]?.detail).toBe('10m');

    const sessions = await sdk.sessions.list('/repo');
    expect(sessions[0]).toMatchObject({
      sessionId: 's-sec',
      state: 'idle',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_500_000,
    });
    expect(sessions[1]).toMatchObject({
      sessionId: 's-proc',
      state: 'running',
      createdAt: 1_700_000_000_000,
    });

    await sdk.terminal.write('term-1', 'pwd\r');
    expect(calls.find(c => c.cmd === 'terminal_write')?.args).toEqual({
      sessionId: 'term-1',
      data: 'pwd\r',
    });
    expect(await sdk.terminal.getHistory('term-1')).toBe('ok\r\n');

    rpc.dispose();
  });
});
