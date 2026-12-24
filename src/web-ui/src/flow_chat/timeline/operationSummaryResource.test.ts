import { expect, it, vi } from 'vitest';
import {
  loadOperationSummary,
  MISSING_OPERATION_SUMMARY_TTL_MS,
} from './operationSummaryResource';

const api = vi.hoisted(() => ({ getOperationSummary: vi.fn() }));
const invokeMock = vi.hoisted(() => vi.fn());
const sessionsMock = vi.hoisted(() => new Map<string, any>());
vi.mock('../../infrastructure/api', () => ({ snapshotAPI: api }));
vi.mock('../../infrastructure/api/service-api/ApiClient', () => ({ api: { invoke: invokeMock } }));
vi.mock('@/flow_chat/store/FlowChatStore', () => ({
  flowChatStore: { getState: () => ({ sessions: sessionsMock }) },
}));
vi.mock('@/infrastructure/peer-device/PeerConnectionManager', () => ({
  peerConnectionManager: { get: () => ({ getState: () => ({ capabilities: { workspaceIdReferencesV1: true } }) }) },
}));

it('bounds IO, drops obsolete queued readers, and retains work needed by another pane', async () => {
  const complete = new Map<string, (value: unknown) => void>();
  api.getOperationSummary.mockImplementation((_session: string, operation: string) => new Promise(resolve => complete.set(operation, resolve)));
  const active = Array.from({ length: 4 }, (_, index) => loadOperationSummary('s', `active-${index}`, 1, () => true));
  let firstReader = true;
  const stale = loadOperationSummary('s', 'stale', 1, () => firstReader);
  const shared = loadOperationSummary('s', 'shared', 1, () => firstReader);
  const secondPane = loadOperationSummary('s', 'shared', 1, () => true);
  expect(secondPane).toBe(shared);
  firstReader = false;
  await vi.waitFor(() => expect(api.getOperationSummary).toHaveBeenCalledTimes(4));
  for (let index = 0; index < 4; index++) complete.get(`active-${index}`)!(null);
  await vi.waitFor(() => expect(api.getOperationSummary).toHaveBeenCalledTimes(5));
  expect(api.getOperationSummary).not.toHaveBeenCalledWith('s', 'stale');
  complete.get('shared')!({ linesAdded: 5, linesRemoved: 2 });
  await Promise.all(active);
  expect(await stale).toBeNull();
  expect(await secondPane).toEqual({ additions: 5, deletions: 2 });
  expect(await loadOperationSummary('s', 'shared', 1, () => true)).toEqual({ additions: 5, deletions: 2 });
  expect(api.getOperationSummary).toHaveBeenCalledTimes(5);
  // A missing snapshot can arrive later; its earlier null is not a cache entry.
  const retry = loadOperationSummary('s', 'active-0', 1, () => true);
  await vi.waitFor(() => expect(api.getOperationSummary).toHaveBeenCalledTimes(6));
  complete.get('active-0')!({ linesAdded: 1, linesRemoved: 0 });
  expect(await retry).toEqual({ additions: 1, deletions: 0 });
});

it('negatively caches Operation not found rejections for a bounded TTL without swallowing transport errors', async () => {
  api.getOperationSummary.mockReset();
  vi.useFakeTimers();
  try {
    api.getOperationSummary.mockRejectedValueOnce(
      new Error('Failed to get operation summary: Operation not found: Delete_17_f3259861'),
    );

    expect(await loadOperationSummary('s-missing', 'Delete_17_f3259861', 2, () => true)).toBeNull();
    expect(api.getOperationSummary).toHaveBeenCalledTimes(1);

    // Repeated remounts within the TTL resolve null immediately without re-invoking IPC.
    expect(await loadOperationSummary('s-missing', 'Delete_17_f3259861', 2, () => true)).toBeNull();
    expect(api.getOperationSummary).toHaveBeenCalledTimes(1);

    // After the negative TTL expires, a later retry reaches the API again.
    vi.advanceTimersByTime(MISSING_OPERATION_SUMMARY_TTL_MS + 1);
    api.getOperationSummary.mockResolvedValueOnce({ linesAdded: 3, linesRemoved: 1 });
    expect(await loadOperationSummary('s-missing', 'Delete_17_f3259861', 2, () => true)).toEqual({
      additions: 3,
      deletions: 1,
    });
    expect(api.getOperationSummary).toHaveBeenCalledTimes(2);

    // Non-not-found errors still reject loudly and are never negatively cached.
    api.getOperationSummary.mockRejectedValueOnce(new Error('SSH connection closed'));
    await expect(loadOperationSummary('s-missing', 'transport-err', 2, () => true)).rejects.toThrow(
      'SSH connection closed',
    );
    api.getOperationSummary.mockResolvedValueOnce({ linesAdded: 2, linesRemoved: 0 });
    expect(await loadOperationSummary('s-missing', 'transport-err', 2, () => true)).toEqual({
      additions: 2,
      deletions: 0,
    });
  } finally {
    vi.useRealTimers();
  }
});

it('recovers across both resource-layer and real SnapshotAPI negative caches after TTL expires', async () => {
  api.getOperationSummary.mockReset();
  invokeMock.mockReset();
  sessionsMock.clear();
  vi.useFakeTimers();
  try {
    const { SnapshotAPI, MISSING_OPERATION_SUMMARY_CACHE_TTL_MS } = await import(
      '../../infrastructure/api/service-api/SnapshotAPI'
    );
    const { activateSurface } = await import('../../infrastructure/peer-device/deviceSurface');
    activateSurface('local');
    expect(MISSING_OPERATION_SUMMARY_CACHE_TTL_MS).toBeLessThanOrEqual(MISSING_OPERATION_SUMMARY_TTL_MS);

    // 直接联动真实 SnapshotAPI 实例与 operationSummaryResource，不自写假缓存
    const realSnapshotAPI = new SnapshotAPI();
    sessionsMock.set('s-two-layer', { workspaceId: 'ws-two-layer' });
    api.getOperationSummary.mockImplementation((session: string, operation: string) =>
      realSnapshotAPI.getOperationSummary(session, operation),
    );

    invokeMock.mockRejectedValueOnce(new Error('Operation not found: op-late'));
    expect(await loadOperationSummary('s-two-layer', 'op-late', 3, () => true)).toBeNull();
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // 真实 SnapshotAPI 自身在短 TTL 内拦截重复直调，不触发额外 IPC
    vi.advanceTimersByTime(MISSING_OPERATION_SUMMARY_CACHE_TTL_MS / 2);
    await expect(realSnapshotAPI.getOperationSummary('s-two-layer', 'op-late'))
      .rejects.toThrow('Operation not found');
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // 上层 10 分钟 TTL 内仍命中资源层负缓存，不触发额外 IPC
    vi.advanceTimersByTime(MISSING_OPERATION_SUMMARY_TTL_MS / 2);
    expect(await loadOperationSummary('s-two-layer', 'op-late', 3, () => true)).toBeNull();
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // 上层 TTL 到期时，下层 SnapshotAPI 短 TTL 早已过期且未因命中续期，真实链条成功恢复晚到摘要
    invokeMock.mockResolvedValueOnce({ operationId: 'op-late', sessionId: 's-two-layer', linesAdded: 9, linesRemoved: 4 });
    vi.advanceTimersByTime(MISSING_OPERATION_SUMMARY_TTL_MS / 2 + 1);
    expect(await loadOperationSummary('s-two-layer', 'op-late', 3, () => true)).toEqual({
      additions: 9,
      deletions: 4,
    });
    expect(invokeMock).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
