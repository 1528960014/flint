import { describe, expect, it, vi } from 'vitest';
import type { PeerApi } from '@/daemon-sdk/domains/remote-workspaces/peer';
import { createPeerEvents } from '@/daemon-sdk/domains/remote-workspaces/peerEvents';
import { createPeerSurface } from './peerScope';
import { watchPeerSession } from './peerSession';
import type { PeerSessionState } from './peerTypes';

const ready = 'relay://session-ready';
const syncError = 'account://session-sync-error';
const ids = { sessionId: 'session', subscriptionId: 'sub-A' };
const live = { ...ids, __openbitfunSourceDeviceId: 'A', live: true };

function ack() {
  let resolve!: (id: string) => void;
  const promise = new Promise<string>(done => { resolve = done; });
  return { resolve, promise };
}

function setup() {
  const bus = new EventTarget();
  const off = vi.fn<(topic: string) => void>();
  const events = createPeerEvents({
    listen<T>(topic: string, listener: (payload: T) => void) {
      const receive = (event: Event) => listener((event as CustomEvent<T>).detail);
      bus.addEventListener(topic, receive);
      return () => { bus.removeEventListener(topic, receive); off(topic); };
    },
    onStateChange: vi.fn(),
  });
  const subscribe = vi.fn<PeerApi['subscribe']>();
  const unsubscribe = vi.fn<PeerApi['unsubscribe']>().mockResolvedValue(undefined);
  const surface = createPeerSurface();
  const watch = () => {
    const scope = surface.activate({ kind: 'peer', deviceId: 'A' });
    const notify = vi.fn<(state: PeerSessionState) => void>();
    const release = watchPeerSession({ events, subscribe, unsubscribe }, scope, 'session', notify);
    return { release, states: () => notify.mock.calls.map(([state]) => state) };
  };
  const emit = (topic: string, detail: unknown) => bus.dispatchEvent(new CustomEvent(topic, { detail }));
  return { surface, watch, subscribe, unsubscribe, emit, off };
}

describe('watchPeerSession', () => {
  it.each([
    { label: 'matching live peer', event: live, afterAck: ['pending', 'live'] },
    { label: 'another peer', event: { ...live, __openbitfunSourceDeviceId: 'B' }, afterAck: ['pending'] },
    { label: 'another session', event: { ...live, sessionId: 'other' }, afterAck: ['pending'] },
    { label: 'another subscription', event: { ...live, subscriptionId: 'other' }, afterAck: ['pending'] },
    { label: 'untagged live claim', event: { ...ids, live: true }, afterAck: ['pending'] },
    { label: 'history completion', event: { ...ids, __openbitfunSourceDeviceId: 'A' }, afterAck: ['pending'] },
    { label: 'offline peer', event: { ...live, live: false }, afterAck: ['pending', 'unavailable'] },
    { label: 'untagged offline receipt', event: { ...ids, live: false }, afterAck: ['pending', 'unavailable'] },
  ])('validates an early ready event: $label', async ({ event, afterAck }) => {
    const { watch, subscribe, unsubscribe, emit } = setup();
    const receipt = ack();
    subscribe.mockReturnValueOnce(receipt.promise);
    const session = watch();
    expect(subscribe).toHaveBeenCalledExactlyOnceWith('A', 'session');
    emit(ready, event);
    expect(session.states()).toEqual(['pending']);
    receipt.resolve('sub-A');
    await receipt.promise;
    expect(session.states()).toEqual(afterAck);
    session.release();
    expect(unsubscribe).toHaveBeenCalledExactlyOnceWith('sub-A');
  });

  it('removes both listeners and unsubscribes once when a live watcher is released', async () => {
    const { watch, subscribe, unsubscribe, emit, off } = setup();
    const receipt = ack();
    subscribe.mockReturnValueOnce(receipt.promise);
    const session = watch();
    receipt.resolve('sub-A');
    await receipt.promise;
    expect(session.states()).toEqual(['pending']); // an ACK alone does not attest liveness
    emit(ready, live);
    emit(syncError, { ...ids, targetDeviceId: 'A', retrying: true });
    emit(ready, { ...ids, live: false });
    expect(session.states()).toEqual(['pending', 'live', 'reconnecting', 'unavailable']);
    session.release();
    session.release();
    emit(ready, live);
    emit(syncError, { ...ids, targetDeviceId: 'A', retrying: true });
    expect(session.states()).toEqual(['pending', 'live', 'reconnecting', 'unavailable']);
    expect(off.mock.calls.flat().sort()).toEqual([syncError, ready]);
    expect(unsubscribe).toHaveBeenCalledExactlyOnceWith('sub-A');
  });

  it('refunds a stale subscribe ACK without disturbing the new epoch on the same device', async () => {
    const { surface, watch, subscribe, unsubscribe, emit, off } = setup();
    const first = ack();
    const second = ack();
    subscribe.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const stale = watch();
    emit(ready, live);
    surface.activate({ kind: 'peer', deviceId: 'B' });
    expect(off.mock.calls.flat().sort()).toEqual([syncError, ready]);
    expect(unsubscribe).not.toHaveBeenCalled(); // the host has not issued an ID yet
    const current = watch();
    emit(ready, { ...live, subscriptionId: 'sub-new' });
    second.resolve('sub-new');
    await second.promise;
    first.resolve('sub-A');
    await first.promise;
    emit(ready, { ...live, live: false });
    stale.release();
    expect(stale.states()).toEqual(['pending']);
    expect(current.states()).toEqual(['pending', 'live']);
    expect(unsubscribe).toHaveBeenCalledExactlyOnceWith('sub-A');
    surface.activate({ kind: 'local' });
    current.release();
    expect(unsubscribe.mock.calls).toEqual([['sub-A'], ['sub-new']]);
  });
});
