import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElectronTransportAdapter } from './electron-adapter';
import { isExpectedTauriRequestError } from './expectedErrors';
import { createTransportAdapter, detectEnvironment, resetTransportAdapter } from './index';
import { ApiClient } from '../service-api/ApiClient';
import {
  beginRuntimeSessionAttachment,
  isRuntimeSessionProjectionStale,
  resetRuntimeSessionEventGateForTest,
  RUNTIME_EVENT_CURSOR_KEY,
  RUNTIME_EVENT_STREAM_ID_KEY,
} from '@/infrastructure/peer-device/runtimeSessionEventGate';
import { setActiveSurfaceDeviceId } from '@/infrastructure/peer-device/deviceSurfaceRouting';
import type { FlintDesktopHostBridge } from '@/infrastructure/desktop-host';

function createMockBridge() {
  const listeners = new Map<string, (payload: unknown) => void>();
  const unlistenSpy = vi.fn();
  const invokeSpy = vi.fn();
  const listenSpy = vi.fn((event: string, cb: (payload: unknown) => void) => {
    listeners.set(event, cb);
    return () => {
      listeners.delete(event);
      unlistenSpy(event);
    };
  });

  const bridge: FlintDesktopHostBridge = {
    host: 'electron',
    protocolVersion: 1,
    transport: {
      invoke: invokeSpy,
      listen: listenSpy,
    },
  };

  return { bridge, invokeSpy, listenSpy, unlistenSpy, listeners };
}

describe('ElectronTransportAdapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRuntimeSessionEventGateForTest();
    setActiveSurfaceDeviceId(null);
    vi.stubGlobal('window', {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is selected automatically by detectEnvironment and createTransportAdapter when Electron bridge exists', () => {
    const { bridge } = createMockBridge();
    vi.stubGlobal('window', { __FLINT_DESKTOP_HOST__: bridge });

    expect(detectEnvironment()).toBe('electron');
    expect(createTransportAdapter()).toBeInstanceOf(ElectronTransportAdapter);
    expect(createTransportAdapter('desktop')).toBeInstanceOf(ElectronTransportAdapter);
  });

  it('invokes commands through the preload bridge and records timing metrics', async () => {
    const { bridge, invokeSpy } = createMockBridge();
    invokeSpy.mockResolvedValueOnce({ status: 'ok' });

    const adapter = new ElectronTransportAdapter(bridge);
    const timing: {
      adapterInitDurationMs?: number;
      invokeDurationMs?: number;
      transportDurationMs?: number;
    } = {};

    const result = await adapter.request<{ status: string }>('get_system_info', { request: {} }, timing);

    expect(result).toEqual({ status: 'ok' });
    expect(invokeSpy).toHaveBeenCalledWith('get_system_info', { request: {} });
    expect(typeof timing.adapterInitDurationMs).toBe('number');
    expect(typeof timing.invokeDurationMs).toBe('number');
    expect(typeof timing.transportDurationMs).toBe('number');
  });

  it('deduplicates shared event subscriptions and cleans up on disconnect', async () => {
    const { bridge, listenSpy, unlistenSpy, listeners } = createMockBridge();
    const adapter = new ElectronTransportAdapter(bridge);

    const receivedA: unknown[] = [];
    const receivedB: unknown[] = [];
    const unsubA = adapter.listen('flint://test-event', data => receivedA.push(data));
    const unsubB = adapter.listen('flint://test-event', data => receivedB.push(data));

    await adapter.waitForListenerRegistrations();
    expect(listenSpy).toHaveBeenCalledTimes(1);

    listeners.get('flint://test-event')?.({ step: 1 });
    expect(receivedA).toEqual([{ step: 1 }]);
    expect(receivedB).toEqual([{ step: 1 }]);

    unsubA();
    expect(unlistenSpy).not.toHaveBeenCalled();

    listeners.get('flint://test-event')?.({ step: 2 });
    expect(receivedA).toEqual([{ step: 1 }]);
    expect(receivedB).toEqual([{ step: 1 }, { step: 2 }]);

    unsubB();
    expect(unlistenSpy).toHaveBeenCalledWith('flint://test-event');
    await adapter.disconnect();
  });

  it('boots ApiClient over ElectronTransportAdapter when __FLINT_DESKTOP_HOST__ is present and __TAURI_INTERNALS__ is absent', async () => {
    const { bridge, invokeSpy, listeners } = createMockBridge();
    invokeSpy.mockResolvedValueOnce({ openedWorkspaces: [] });
    vi.stubGlobal('window', { __FLINT_DESKTOP_HOST__: bridge });
    await resetTransportAdapter();

    const client = new ApiClient({ enableLogging: false });
    expect(client.getAdapter()).toBeInstanceOf(ElectronTransportAdapter);

    const result = await client.invoke('get_opened_workspaces');
    expect(result).toEqual({ openedWorkspaces: [] });
    expect(invokeSpy).toHaveBeenCalledWith('get_opened_workspaces', {});

    const received: unknown[] = [];
    const unsub = client.listen('flint://boot-ready', data => received.push(data));
    await client.waitForListenerRegistrations();
    listeners.get('flint://boot-ready')?.({ ok: true });
    expect(received).toEqual([{ ok: true }]);

    unsub();
    await resetTransportAdapter();
  });

  it('classifies expected errors without importing tauri-adapter', () => {
    expect(isExpectedTauriRequestError(
      'get_config',
      { request: { path: 'font', skipRetryOnNotFound: true } },
      new Error("Config path not found: 'font'"),
    )).toBe(true);
    expect(isExpectedTauriRequestError(
      'get_config',
      { request: { path: 'font' } },
      new Error("Config path not found: 'font'"),
    )).toBe(false);
    expect(isExpectedTauriRequestError(
      'get_configs',
      { request: { paths: ['font', 'editor'], skipRetryOnNotFound: false } },
      new Error("Config path not found: 'editor'"),
    )).toBe(true);
    expect(isExpectedTauriRequestError(
      'get_config',
      { request: { path: 'font', skipRetryOnNotFound: false } },
      new Error("Config path not found: 'unrelated'"),
    )).toBe(false);
    expect(isExpectedTauriRequestError(
      'get_external_source_control_snapshot',
      { request: { workspaceId: 'ws-1' } },
      new Error(JSON.stringify({ code: 'host_unavailable', detail: 'unavailable', retryable: true })),
    )).toBe(true);
    expect(isExpectedTauriRequestError(
      'get_operation_summary',
      { request: { sessionId: 's1', operationId: 'op1' } },
      new Error('Failed to get operation summary: Operation not found: op1'),
    )).toBe(true);
    expect(isExpectedTauriRequestError(
      'read_file_content',
      { request: { filePath: '/home/user/.flint/personal_assistant/workspace/BOOTSTRAP.md', assistantBootstrapProbe: true } },
      new Error('No such file or directory (os error 2)'),
    )).toBe(true);
    expect(isExpectedTauriRequestError(
      'get_file_metadata',
      { request: { path: '/home/user/.flint/personal_assistant/workspace/BOOTSTRAP.md', assistantBootstrapProbe: true } },
      new Error('Failed to stat /home/user/.flint/personal_assistant/workspace/BOOTSTRAP.md: No such file or directory (os error 2)'),
    )).toBe(true);
    expect(isExpectedTauriRequestError(
      'get_file_metadata',
      { request: { path: '/home/user/.flint/personal_assistant/workspace/BOOTSTRAP.md', assistantBootstrapProbe: true } },
      new Error('Remote file does not exist: /home/user/.flint/personal_assistant/workspace/BOOTSTRAP.md'),
    )).toBe(true);
    expect(isExpectedTauriRequestError(
      'get_file_metadata',
      { request: { path: '/home/user/repo/BOOTSTRAP.md' } },
      new Error('Remote file does not exist: /home/user/repo/BOOTSTRAP.md'),
    )).toBe(false);
    expect(isExpectedTauriRequestError(
      'get_file_metadata',
      { request: { path: '/abs/ENOENT/BOOTSTRAP.md', assistantBootstrapProbe: true } },
      new Error('Failed to stat /abs/ENOENT/BOOTSTRAP.md: Permission denied (os error 13)'),
    )).toBe(false);
    expect(isExpectedTauriRequestError(
      'read_file_content',
      { request: { filePath: '/repo/docs/BOOTSTRAP.md' } },
      new Error('No such file or directory (os error 2)'),
    )).toBe(false);
    expect(isExpectedTauriRequestError(
      'read_file_content',
      { request: { filePath: 'BOOTSTRAP.md', assistantBootstrapProbe: true } },
      new Error("Failed to read file '/abs/ENOENT/BOOTSTRAP.md': Permission denied (os error 13)"),
    )).toBe(false);
    expect(isExpectedTauriRequestError(
      'read_file_content',
      { request: { filePath: '/project/docs/bootstrap.md', assistantBootstrapProbe: true } },
      new Error('No such file or directory (os error 2)'),
    )).toBe(false);
    expect(isExpectedTauriRequestError(
      'read_file_content',
      { request: { filePath: '/home/user/.flint/personal_assistant/workspace/BOOTSTRAP.md', assistantBootstrapProbe: true } },
      new Error('File not found'),
    )).toBe(true);
    expect(isExpectedTauriRequestError(
      'read_file_content',
      { request: { filePath: '/home/user/.flint/personal_assistant/workspace/BOOTSTRAP.md', assistantBootstrapProbe: true } },
      new Error('Permission denied (os error 13)'),
    )).toBe(false);
    expect(isExpectedTauriRequestError(
      'read_file_content',
      { request: { filePath: '/home/user/.flint/personal_assistant/workspace/SOUL.md', assistantBootstrapProbe: true } },
      new Error('No such file or directory (os error 2)'),
    )).toBe(false);
  });

  it('only treats the exact Antigravity sign-in prerequisite on a connect request as expected', async () => {
    const { bridge, invokeSpy } = createMockBridge();
    const adapter = new ElectronTransportAdapter(bridge);
    const action = 'get_acp_session_options';
    const request = { clientId: 'antigravity', observeOnly: false };
    const expected = new Error('Configuration error: antigravity.not_signed_in: add an account');
    expect(isExpectedTauriRequestError(action, { request }, expected)).toBe(true);
    expect(isExpectedTauriRequestError(action, { request: { ...request, observeOnly: true } }, expected)).toBe(false);
    expect(isExpectedTauriRequestError(action, { request: { ...request, clientId: 'omp' } }, expected)).toBe(false);
    expect(isExpectedTauriRequestError(action, { request }, new Error('Antigravity host offline'))).toBe(false);
    expect(isExpectedTauriRequestError(action, { request }, new Error('antigravity.not_signed_in_malformed'))).toBe(false);
    invokeSpy.mockRejectedValueOnce(expected);
    await expect(adapter.request(action, { request })).rejects.toThrow('antigravity.not_signed_in');
  });

  it('records invoke and transport timing when a request rejects', async () => {
    const { bridge, invokeSpy } = createMockBridge();
    invokeSpy.mockRejectedValueOnce(new Error("Config path not found: 'font'"));

    const adapter = new ElectronTransportAdapter(bridge);
    const timing: {
      adapterInitDurationMs?: number;
      invokeDurationMs?: number;
      transportDurationMs?: number;
    } = {};

    await expect(adapter.request('get_config', {
      request: { path: 'font', skipRetryOnNotFound: true },
    }, timing)).rejects.toThrow("Config path not found: 'font'");

    expect(timing.adapterInitDurationMs).toEqual(expect.any(Number));
    expect(timing.invokeDurationMs).toEqual(expect.any(Number));
    expect(timing.transportDurationMs).toEqual(expect.any(Number));
  });

  it('routes a positioned Electron event once across adapter instances sharing a bridge', async () => {
    const { bridge, listenSpy, unlistenSpy, listeners } = createMockBridge();
    const firstAdapter = new ElectronTransportAdapter(bridge);
    const secondAdapter = new ElectronTransportAdapter(bridge);
    const first = vi.fn();
    const second = vi.fn();

    const unlistenFirst = firstAdapter.listen('agentic://dialog-turn-completed', first);
    await firstAdapter.waitForListenerRegistrations();
    const unlistenSecond = secondAdapter.listen('agentic://dialog-turn-completed', second);
    await secondAdapter.waitForListenerRegistrations();

    expect(listenSpy).toHaveBeenCalledTimes(1);
    listeners.get('agentic://dialog-turn-completed')?.({
      sessionId: 'session-1',
      turnId: 'turn-1',
      success: true,
      [RUNTIME_EVENT_STREAM_ID_KEY]: 'runtime-1',
      [RUNTIME_EVENT_CURSOR_KEY]: 14,
    });

    const expectedPayload = {
      sessionId: 'session-1',
      turnId: 'turn-1',
      success: true,
    };
    expect(first).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledWith(expectedPayload);
    expect(second).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledWith(expectedPayload);

    unlistenFirst();
    expect(unlistenSpy).not.toHaveBeenCalled();
    unlistenSecond();
    expect(unlistenSpy).toHaveBeenCalledOnce();
  });

  it('disconnects only the subscriptions owned by that adapter', async () => {
    const { bridge, unlistenSpy, listeners } = createMockBridge();
    const firstAdapter = new ElectronTransportAdapter(bridge);
    const secondAdapter = new ElectronTransportAdapter(bridge);
    const first = vi.fn();
    const second = vi.fn();

    firstAdapter.listen('account://login-state', first);
    secondAdapter.listen('account://login-state', second);
    await Promise.all([
      firstAdapter.waitForListenerRegistrations(),
      secondAdapter.waitForListenerRegistrations(),
    ]);

    await firstAdapter.disconnect();
    expect(unlistenSpy).not.toHaveBeenCalled();

    listeners.get('account://login-state')?.({ logged_in: true });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledWith({ logged_in: true });

    await secondAdapter.disconnect();
    expect(unlistenSpy).toHaveBeenCalledOnce();
  });

  it('rejects delayed source-device events after the rendered device changes', async () => {
    const { bridge, listeners } = createMockBridge();
    const adapter = new ElectronTransportAdapter(bridge);
    const delivered = vi.fn();
    const unlisten = adapter.listen('agentic://text-chunk', delivered);
    await adapter.waitForListenerRegistrations();

    const attachment = beginRuntimeSessionAttachment('local', 'same-session');
    listeners.get('agentic://text-chunk')?.({
      sessionId: 'same-session',
      text: 'local-secret',
      [RUNTIME_EVENT_STREAM_ID_KEY]: 'local-runtime',
      [RUNTIME_EVENT_CURSOR_KEY]: 2,
    });
    setActiveSurfaceDeviceId('peer-b');
    attachment.finish({ streamId: 'local-runtime', cursor: 1 });

    expect(delivered).not.toHaveBeenCalled();
    expect(isRuntimeSessionProjectionStale('local', 'same-session')).toBe(true);

    unlisten();
    await adapter.disconnect();
  });

  it('does not release a held event to unsubscribed or replacement listeners', async () => {
    const { bridge, listeners } = createMockBridge();
    const firstAdapter = new ElectronTransportAdapter(bridge);
    const first = vi.fn();
    const unlistenFirst = firstAdapter.listen('agentic://text-chunk', first);
    await firstAdapter.waitForListenerRegistrations();

    const attachment = beginRuntimeSessionAttachment('local', 'session-1');
    listeners.get('agentic://text-chunk')?.({
      sessionId: 'session-1',
      text: 'held',
      [RUNTIME_EVENT_STREAM_ID_KEY]: 'runtime-1',
      [RUNTIME_EVENT_CURSOR_KEY]: 2,
    });
    unlistenFirst();

    const secondAdapter = new ElectronTransportAdapter(bridge);
    const second = vi.fn();
    const unlistenSecond = secondAdapter.listen('agentic://text-chunk', second);
    await secondAdapter.waitForListenerRegistrations();

    attachment.finish({ streamId: 'runtime-1', cursor: 1 });
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(isRuntimeSessionProjectionStale('local', 'session-1')).toBe(true);

    unlistenSecond();
  });

  it('cleans up failed listener registrations from eventSubscriptions and allows re-subscribing', async () => {
    const mockA = createMockBridge();
    let failNext = true;
    mockA.listenSpy.mockImplementation((event: string, cb: (payload: unknown) => void) => {
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error('IPC listen failed'));
      }
      mockA.listeners.set(event, cb);
      return () => {
        mockA.listeners.delete(event);
        mockA.unlistenSpy(event);
      };
    });

    const adapter = new ElectronTransportAdapter(mockA.bridge);
    const firstCb = vi.fn();
    const unlistenFailed = adapter.listen('flint://flaky', firstCb);
    await adapter.waitForListenerRegistrations();

    // Failed registration should not have leaked an active subscription on the adapter.
    expect((adapter as unknown as { eventSubscriptions: Set<unknown> }).eventSubscriptions.size).toBe(0);
    // Calling the returned unlisten after a failed registration is a safe no-op.
    unlistenFailed();
    expect(mockA.unlistenSpy).not.toHaveBeenCalled();

    // A subsequent subscription on the same event must register cleanly.
    const secondCb = vi.fn();
    const unlistenOk = adapter.listen('flint://flaky', secondCb);
    await adapter.waitForListenerRegistrations();
    mockA.listeners.get('flint://flaky')?.({ recovered: true });

    expect(firstCb).not.toHaveBeenCalled();
    expect(secondCb).toHaveBeenCalledWith({ recovered: true });
    unlistenOk();
    expect(mockA.unlistenSpy).toHaveBeenCalledWith('flint://flaky');
  });

  it('isolates shared event listeners across separate explicitBridge instances', async () => {
    const mockA = createMockBridge();
    const mockB = createMockBridge();
    const adapterA = new ElectronTransportAdapter(mockA.bridge);
    const adapterB = new ElectronTransportAdapter(mockB.bridge);
    const cbA = vi.fn();
    const cbB = vi.fn();

    const unsubA = adapterA.listen('flint://shared-name', cbA);
    const unsubB = adapterB.listen('flint://shared-name', cbB);
    await Promise.all([
      adapterA.waitForListenerRegistrations(),
      adapterB.waitForListenerRegistrations(),
    ]);

    expect(mockA.listenSpy).toHaveBeenCalledTimes(1);
    expect(mockB.listenSpy).toHaveBeenCalledTimes(1);

    mockA.listeners.get('flint://shared-name')?.({ from: 'A' });
    expect(cbA).toHaveBeenCalledWith({ from: 'A' });
    expect(cbB).not.toHaveBeenCalled();

    mockB.listeners.get('flint://shared-name')?.({ from: 'B' });
    expect(cbB).toHaveBeenCalledWith({ from: 'B' });

    unsubA();
    expect(mockA.unlistenSpy).toHaveBeenCalledWith('flint://shared-name');
    expect(mockB.unlistenSpy).not.toHaveBeenCalled();

    unsubB();
    expect(mockB.unlistenSpy).toHaveBeenCalledWith('flint://shared-name');
  });

  it('suppresses degraded warnings and shutdown invoke errors once quitting is signalled', async () => {
    const { bridge, invokeSpy, listeners } = createMockBridge();
    const adapter = new ElectronTransportAdapter(bridge);
    await adapter.connect();
    await adapter.waitForListenerRegistrations();

    listeners.get('flint://daemon-status')?.({ state: 'stopped', quitting: true });
    invokeSpy.mockRejectedValueOnce(new Error("flint-daemon is shutting down while invoking 'mark_openbitfun_control_surface_unready'."));

    await expect(adapter.request('mark_openbitfun_control_surface_unready')).rejects.toThrow(
      'flint-daemon is shutting down',
    );
  });
});
