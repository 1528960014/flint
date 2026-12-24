import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SnapshotAPI, MISSING_OPERATION_SUMMARY_CACHE_TTL_MS } from './SnapshotAPI';
import { MISSING_OPERATION_SUMMARY_TTL_MS } from '@/flow_chat/timeline/operationSummaryResource';
import { activateSurface, isSurfaceChangedError } from '@/infrastructure/peer-device/deviceSurface';

const invokeMock = vi.hoisted(() => vi.fn());
const peerCapabilities = vi.hoisted(() => ({ workspaceIdReferencesV1: true }));
const sessionsMock = vi.hoisted(() => new Map<string, any>());
vi.mock('./ApiClient', () => ({ api: { invoke: invokeMock } }));
vi.mock('@/flow_chat/store/FlowChatStore', () => ({
  flowChatStore: { getState: () => ({ sessions: sessionsMock }) },
}));
vi.mock('@/infrastructure/peer-device/PeerConnectionManager', () => ({
  peerConnectionManager: { get: () => ({ getState: () => ({ capabilities: peerCapabilities }) }) },
}));

describe('SnapshotAPI workspace identity', () => {
  let snapshotAPI: SnapshotAPI;
  beforeEach(() => {
    activateSurface('local');
    snapshotAPI = new SnapshotAPI();
    invokeMock.mockReset();
    sessionsMock.clear();
    peerCapabilities.workspaceIdReferencesV1 = true;
  });

  it('deduplicates concurrent reads by workspace ID and allows another read after settlement', async () => {
    const stats = { session_id: 'session-1', total_files: 2 };
    invokeMock.mockResolvedValue(stats);
    const first = snapshotAPI.getSessionStats('session-1', 'opaque-id');
    const second = snapshotAPI.getSessionStats('session-1', 'opaque-id');
    await expect(Promise.all([first, second])).resolves.toEqual([stats, stats]);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('get_session_stats', {
      request: { session_id: 'session-1', workspaceId: 'opaque-id' },
    });
    await snapshotAPI.getSessionStats('session-1', 'opaque-id');
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it('does not merge two IDs whose stored roots are identical', async () => {
    sessionsMock.set('a', { workspaceId: 'id-a', workspacePath: '/same/root' });
    sessionsMock.set('b', { workspaceId: 'id-b', workspacePath: '/same/root' });
    invokeMock.mockResolvedValue({});
    await Promise.all([snapshotAPI.getSessionStats('a'), snapshotAPI.getSessionStats('b')]);
    expect(invokeMock.mock.calls.map(([, args]) => args.request.workspaceId)).toEqual(['id-a', 'id-b']);
  });

  it('keeps the session ID binding for remote mutations and offline operation history', async () => {
    sessionsMock.set('remote-session', {
      workspaceId: 'remote-object', workspacePath: '/srv/project',
      remoteConnectionId: 'ssh:old', remoteSshHost: 'old.example',
    });
    invokeMock.mockResolvedValue({});
    await snapshotAPI.rejectFileModifications('remote-session', 'src/main.rs');
    await snapshotAPI.getOperationDiff('remote-session', 'src/main.rs', 'operation-1');
    await snapshotAPI.getOperationSummary('remote-session', 'operation-1');
    for (const [, args] of invokeMock.mock.calls) {
      expect(args.request.workspaceId).toBe('remote-object');
      expect(args.request).not.toHaveProperty('workspacePath');
      expect(args.request).not.toHaveProperty('remoteConnectionId');
      expect(args.request).not.toHaveProperty('remoteSshHost');
    }
  });

  it('does not reinterpret a legacy path-only session before catalog migration', async () => {
    sessionsMock.set('legacy', { workspacePath: '/srv/shared', config: { remoteSshHost: 'host' } });
    await expect(snapshotAPI.getOperationSummary('legacy', 'operation-1')).rejects.toThrow('workspaceId');
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('rejects a caller trying to replace a known session owner', async () => {
    sessionsMock.set('session', { workspaceId: 'owner' });
    await expect(snapshotAPI.rejectFileModifications('session', 'file', 'different')).rejects.toThrow('does not match');
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('ignores stale SSH metadata on a local session', async () => {
    sessionsMock.set('local', { config: { workspaceId: 'local-object', remoteSshHost: 'stale-host' } });
    invokeMock.mockResolvedValue({});
    await snapshotAPI.getSessionStats('local');
    expect(invokeMock).toHaveBeenCalledWith('get_session_stats', {
      request: { session_id: 'local', workspaceId: 'local-object' },
    });
  });

  it('never reuses a pending response across device surface activations', async () => {
    let resolveFirst!: (value: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }));
    invokeMock.mockResolvedValueOnce({ linesAdded: 2 });
    const first = snapshotAPI.getOperationSummary('same-session', 'operation-1', 'same-id');
    const firstRejection = expect(first).rejects.toSatisfy(isSurfaceChangedError);
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1));
    activateSurface('peer-b');
    const second = snapshotAPI.getOperationSummary('same-session', 'operation-1', 'same-id');
    await expect(second).resolves.toMatchObject({ linesAdded: 2 });
    expect(invokeMock).toHaveBeenCalledTimes(2);
    resolveFirst({ linesAdded: 1 });
    await firstRejection;
  });

  it('does not dispatch after the driving host changes during serialization', async () => {
    const pending = snapshotAPI.getSessionStats('session', 'same-id');
    const rejection = expect(pending).rejects.toThrow();
    activateSurface('peer-c');
    await rejection;
    expect(invokeMock).not.toHaveBeenCalled();
  });
  it('serializes a legacy peer request from the selected ID, including the remote host', async () => {
    peerCapabilities.workspaceIdReferencesV1 = false;
    activateSurface('legacy-peer');
    const records = [
      { id: 'local-id', rootPath: '/same/root', workspaceKind: 'normal' },
      { id: 'remote-id', rootPath: '/same/root', workspaceKind: 'remote', connectionId: 'ssh-id', sshHost: 'host' },
    ];
    invokeMock.mockImplementation(async (command: string) =>
      command === 'get_opened_workspaces' || command === 'get_recent_workspaces' ? records : {});
    await snapshotAPI.getOperationSummary('session', 'operation', 'remote-id');
    expect(invokeMock).toHaveBeenCalledWith('get_operation_summary', {
      request: { sessionId: 'session', operationId: 'operation', workspacePath: '/same/root',
        remoteConnectionId: 'ssh-id', remoteSshHost: 'host' },
    });
  });

  it('stops a multi-turn snapshot read when the device changes during a turn read', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'get_session_turns') return [0, 1];
      if (command === 'get_turn_files') {
        activateSurface('other-device');
        return ['old-device.txt'];
      }
      return [];
    });

    await expect(snapshotAPI.getSessionTurnSnapshots('same-session', 'same-workspace'))
      .rejects.toSatisfy(isSurfaceChangedError);
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      'get_session_turns', 'get_turn_files',
    ]);
  });

  it('negative-caches missing operation summaries per surface without caching transport failures', async () => {
    invokeMock.mockRejectedValueOnce(new Error('Operation not found: call_missing'));

    await expect(snapshotAPI.getOperationSummary('s1', 'call_missing', 'ws-1'))
      .rejects.toThrow('Operation not found');
    await expect(snapshotAPI.getOperationSummary('s1', 'call_missing', 'ws-1'))
      .rejects.toThrow('Operation not found');
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // Switching device surface must bypass the prior surface's negative cache.
    activateSurface('other-device');
    invokeMock.mockResolvedValueOnce({ operationId: 'call_missing', sessionId: 's1' });
    await expect(snapshotAPI.getOperationSummary('s1', 'call_missing', 'ws-1'))
      .resolves.toMatchObject({ operationId: 'call_missing' });
    expect(invokeMock).toHaveBeenCalledTimes(2);

    // Transient transport errors must not be negative-cached.
    invokeMock.mockRejectedValueOnce(new Error('SSH connection closed'));
    await expect(snapshotAPI.getOperationSummary('s1', 'call_net', 'ws-1'))
      .rejects.toThrow('SSH connection closed');
    invokeMock.mockResolvedValueOnce({ operationId: 'call_net', sessionId: 's1' });
    await expect(snapshotAPI.getOperationSummary('s1', 'call_net', 'ws-1'))
      .resolves.toMatchObject({ operationId: 'call_net' });
    expect(invokeMock).toHaveBeenCalledTimes(4);
  });

  it('uses a fixed non-sliding short TTL <= upper-layer TTL so late operation summaries recover', async () => {
    expect(MISSING_OPERATION_SUMMARY_CACHE_TTL_MS).toBeLessThanOrEqual(MISSING_OPERATION_SUMMARY_TTL_MS);
    vi.useFakeTimers();
    try {
      invokeMock.mockRejectedValueOnce(new Error('Operation not found: call_late'));

      await expect(snapshotAPI.getOperationSummary('s1', 'call_late', 'ws-1'))
        .rejects.toThrow('Operation not found');
      expect(invokeMock).toHaveBeenCalledTimes(1);

      // Hitting near the end of TTL must NOT extend expiry (fixed TTL, no LRU sliding).
      vi.advanceTimersByTime(MISSING_OPERATION_SUMMARY_CACHE_TTL_MS - 1_000);
      await expect(snapshotAPI.getOperationSummary('s1', 'call_late', 'ws-1'))
        .rejects.toThrow('Operation not found');
      expect(invokeMock).toHaveBeenCalledTimes(1);

      // Crossing the original TTL boundary allows recovery without waiting another full TTL.
      vi.advanceTimersByTime(1_001);
      invokeMock.mockResolvedValueOnce({ operationId: 'call_late', sessionId: 's1', linesAdded: 4 });
      await expect(snapshotAPI.getOperationSummary('s1', 'call_late', 'ws-1'))
        .resolves.toMatchObject({ operationId: 'call_late', linesAdded: 4 });
      expect(invokeMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses structured composite keys so colons in sessionId or operationId cannot collide', async () => {
    invokeMock.mockRejectedValueOnce(new Error('Operation not found: c'));
    await expect(snapshotAPI.getOperationSummary('a:b', 'c', 'ws-1'))
      .rejects.toThrow('Operation not found');

    // ('a', 'b:c') would collide with ('a:b', 'c') under naive colon concatenation.
    invokeMock.mockResolvedValueOnce({ operationId: 'b:c', sessionId: 'a', linesAdded: 7 });
    await expect(snapshotAPI.getOperationSummary('a', 'b:c', 'ws-1'))
      .resolves.toMatchObject({ operationId: 'b:c', linesAdded: 7 });
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it('bounds the missing operation summary negative cache to 512 entries with true LRU eviction and non-sliding TTL', async () => {
    vi.useFakeTimers();
    try {
      invokeMock.mockImplementation(async (_command: string, args: { request: { operationId: string } }) => {
        throw new Error(`Operation not found: ${args.request.operationId}`);
      });

      for (let i = 0; i < 512; i++) {
        await expect(snapshotAPI.getOperationSummary('s1', `op-${i}`, 'ws-1')).rejects.toThrow();
      }
      expect(invokeMock).toHaveBeenCalledTimes(512);

      // 热点访问 op-0：将其刷新到 LRU 尾部，同时推进半个 TTL 检验绝不续期
      vi.advanceTimersByTime(MISSING_OPERATION_SUMMARY_CACHE_TTL_MS / 2);
      await expect(snapshotAPI.getOperationSummary('s1', 'op-0', 'ws-1')).rejects.toThrow();
      expect(invokeMock).toHaveBeenCalledTimes(512);

      // 写入 op-512 触发容量淘汰：最久未访问的 op-1 被淘汰，热点 op-0 保留
      await expect(snapshotAPI.getOperationSummary('s1', 'op-512', 'ws-1')).rejects.toThrow();
      expect(invokeMock).toHaveBeenCalledTimes(513);

      await expect(snapshotAPI.getOperationSummary('s1', 'op-0', 'ws-1')).rejects.toThrow();
      expect(invokeMock).toHaveBeenCalledTimes(513);
      await expect(snapshotAPI.getOperationSummary('s1', 'op-1', 'ws-1')).rejects.toThrow();
      expect(invokeMock).toHaveBeenCalledTimes(514);

      // 超过 op-0 原始 TTL 后（未因热点访问续期），op-0 到期重新查询后端
      vi.advanceTimersByTime(MISSING_OPERATION_SUMMARY_CACHE_TTL_MS / 2 + 1);
      invokeMock.mockResolvedValueOnce({ operationId: 'op-0', sessionId: 's1', linesAdded: 3 });
      await expect(snapshotAPI.getOperationSummary('s1', 'op-0', 'ws-1'))
        .resolves.toMatchObject({ operationId: 'op-0', linesAdded: 3 });
      expect(invokeMock).toHaveBeenCalledTimes(515);
    } finally {
      vi.useRealTimers();
    }
  });

});
