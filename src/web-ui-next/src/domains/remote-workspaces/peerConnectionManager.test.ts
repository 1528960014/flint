import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PeerApi } from '@/daemon-sdk/domains/remote-workspaces/peer';
import { PeerError } from '@/daemon-sdk/domains/remote-workspaces/peerWire';
import { PeerConnectionManager } from './peerConnectionManager';
import type { PeerConnectionState } from './peerTypes';

const pong = { hostKind: 'cli' as const, workspaceIds: true, uiReady: true, callerAttached: null };

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const api = {
    ping: vi.fn<PeerApi['ping']>().mockResolvedValue(pong),
    attach: vi.fn<PeerApi['attach']>().mockResolvedValue(undefined),
    detach: vi.fn<PeerApi['detach']>().mockResolvedValue(undefined),
  };
  const publish = vi.fn<(state: PeerConnectionState | null) => void>();
  return { api, publish, manager: new PeerConnectionManager(api, publish) };
}

describe('PeerConnectionManager', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('waits for UI readiness and this handshake’s attach acknowledgement', async () => {
    const { api, manager, publish } = setup();
    const ack = gate();
    api.ping.mockResolvedValueOnce({ ...pong, uiReady: false })
      .mockResolvedValueOnce({ ...pong, callerAttached: true });
    api.attach.mockReturnValueOnce(ack.promise);
    const ready = vi.fn();
    const connection = manager.connect('A', 'local').then(ready);
    expect(publish).toHaveBeenLastCalledWith({ deviceId: 'A', health: 'connecting', failures: 0, hostKind: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ health: 'starting' }));
    expect(api.attach).not.toHaveBeenCalled();
    await vi.advanceTimersToNextTimerAsync();
    expect(api.attach).toHaveBeenCalledExactlyOnceWith('A', 'local');
    expect(ready).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    ack.resolve();
    await connection;
    expect(publish).toHaveBeenLastCalledWith({ deviceId: 'A', health: 'ready', failures: 0, hostKind: 'cli' });
    await manager.disconnect();
  });

  it.each([
    { stage: 'attach' as const, kind: 'refused' as const, health: 'refused' },
    { stage: 'ping' as const, kind: 'offline' as const, health: 'unavailable' },
    { stage: 'ping' as const, kind: 'identity' as const, health: 'unavailable' },
  ])('rejects initial $stage/$kind without retrying', async ({ stage, kind, health }) => {
    const { api, manager, publish } = setup();
    api[stage].mockRejectedValueOnce(new PeerError(kind));
    await expect(manager.connect('A', 'local')).rejects.toMatchObject({ kind });
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: 'A', health, failures: 1 }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.ping).toHaveBeenCalledTimes(1);
    expect(api.attach).toHaveBeenCalledTimes(stage === 'ping' ? 0 : 1);
    expect(api.detach).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses backoff after transport loss and only recovers after a fresh attach', async () => {
    const { api, manager, publish } = setup();
    await manager.connect('A', 'local');
    api.ping.mockRejectedValueOnce(new PeerError('offline')).mockRejectedValueOnce(new PeerError('offline'));
    await vi.advanceTimersToNextTimerAsync(); // failed keepalive
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ health: 'reconnecting', failures: 1 }));
    const outage = Date.now();
    await vi.advanceTimersToNextTimerAsync();
    const firstDelay = Date.now() - outage;
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ health: 'reconnecting', failures: 2 }));
    const recovery = gate();
    api.attach.mockReturnValueOnce(recovery.promise);
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now() - outage - firstDelay).toBeGreaterThan(firstDelay);
    expect(api.attach).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ health: 'reconnecting' }));
    recovery.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ health: 'ready', failures: 0 }));
    await vi.advanceTimersToNextTimerAsync(); // legacy hosts omit callerAttached
    expect(api.ping).toHaveBeenCalledTimes(5);
    expect(api.attach).toHaveBeenCalledTimes(2);
    await manager.disconnect();
  });

  it('stops recovery on a refused re-attach rather than looping', async () => {
    const { api, manager, publish } = setup();
    await manager.connect('A', 'local');
    api.ping.mockResolvedValueOnce({ ...pong, callerAttached: false });
    api.attach.mockRejectedValueOnce(new PeerError('refused'));
    await vi.advanceTimersToNextTimerAsync();
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ health: 'reconnecting' }));
    await vi.advanceTimersToNextTimerAsync();
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ health: 'refused' }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.attach).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('exhausts a finite retry budget during a sustained outage', async () => {
    const { api, manager, publish } = setup();
    await manager.connect('A', 'local');
    api.ping.mockRejectedValue(new PeerError('offline'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: 'A', health: 'unavailable' }));
    expect(api.detach).toHaveBeenCalledExactlyOnceWith('A', 'local');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears local use and the pending retry before detach completes', async () => {
    const { api, manager, publish } = setup();
    await manager.connect('A', 'local');
    api.ping.mockRejectedValueOnce(new PeerError('offline'));
    await vi.advanceTimersToNextTimerAsync();
    const ack = gate();
    api.detach.mockReturnValueOnce(ack.promise);
    const disconnected = manager.disconnect();
    expect(publish).toHaveBeenLastCalledWith(null);
    expect(vi.getTimerCount()).toBe(0);
    expect(api.ping.mock.calls[0]?.[2]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.ping).toHaveBeenCalledTimes(2);
    expect(api.detach).toHaveBeenCalledExactlyOnceWith('A', 'local');
    ack.resolve();
    await disconnected;
  });

  it('rejects a superseded connect even if its ping ignores abort', async () => {
    const { api, manager, publish } = setup();
    const late = gate();
    api.ping.mockImplementationOnce(async () => { await late.promise; return pong; });
    const cancelled = expect(manager.connect('A', 'one')).rejects.toMatchObject({ kind: 'aborted' });
    await manager.connect('B', 'two');
    await cancelled;
    late.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.attach).toHaveBeenCalledExactlyOnceWith('B', 'two');
    expect(api.detach).not.toHaveBeenCalled();
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: 'B', health: 'ready' }));
    await manager.disconnect();
  });

  it('detaches a late acknowledgement after disconnect, without reviving the epoch', async () => {
    const { api, manager, publish } = setup();
    const late = gate();
    api.attach.mockReturnValueOnce(late.promise);
    const cancelled = expect(manager.connect('A', 'one')).rejects.toMatchObject({ kind: 'aborted' });
    await vi.advanceTimersByTimeAsync(0);
    await manager.disconnect();
    await cancelled;
    expect(api.detach).not.toHaveBeenCalled();
    late.resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.detach).toHaveBeenCalledExactlyOnceWith('A', 'one');
    expect(publish.mock.calls.map(([s]) => s?.health ?? null)).toEqual(['connecting', null]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('A → B → A orders the new A attach behind the old A cleanup, but never blocks B on A', async () => {
    const { api, manager, publish } = setup();
    const oldAttach = gate();
    const oldDetach = gate();
    api.attach.mockReturnValueOnce(oldAttach.promise);
    api.detach.mockImplementation(async id => { if (id === 'A') await oldDetach.promise; });
    const cancelled = expect(manager.connect('A', 'local')).rejects.toMatchObject({ kind: 'aborted' });
    await vi.advanceTimersByTimeAsync(0);
    await manager.connect('B', 'local');
    await cancelled;
    const latest = manager.connect('A', 'local');
    await vi.advanceTimersByTimeAsync(0);
    expect(api.attach.mock.calls).toEqual([['A', 'local'], ['B', 'local']]);
    expect(api.detach.mock.calls).toEqual([['B', 'local']]);
    oldAttach.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.detach.mock.calls).toEqual([['B', 'local'], ['A', 'local']]);
    expect(api.attach).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: 'A', health: 'connecting' }));
    oldDetach.resolve();
    await latest;
    expect(api.attach.mock.calls[2]).toEqual(['A', 'local']);
    expect(publish.mock.calls.filter(([s]) => s?.health === 'ready').map(([s]) => s?.deviceId)).toEqual(['B', 'A']);
    await manager.disconnect();
  });
});
