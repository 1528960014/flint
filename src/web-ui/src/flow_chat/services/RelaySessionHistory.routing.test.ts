// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { emit as emitNative } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { activateSurface } from '@/infrastructure/peer-device/deviceSurface';
import { setActiveSurfaceDeviceId } from '@/infrastructure/peer-device/deviceSurfaceRouting';
import { TauriTransportAdapter } from '@/infrastructure/api/adapters/tauri-adapter';
import { prewarmRelaySessionHistory, RelaySessionHistory } from './RelaySessionHistory';

const native = vi.hoisted(() => ({
  waitForFeeds: () => Promise.resolve(),
  subscribe: vi.fn(async (..._args: unknown[]) => 'warm-subscription'), unsubscribe: vi.fn(async () => {}),
}));
vi.mock('@/infrastructure/api/service-api/RemoteConnectAPI', async () => {
  const { TauriTransportAdapter } = await import('@/infrastructure/api/adapters/tauri-adapter');
  const adapter = new TauriTransportAdapter();
  native.waitForFeeds = () => adapter.waitForListenerRegistrations();
  return { remoteConnectAPI: {
    onSessionRecord: (callback: (value: unknown) => void) => adapter.listen('session-record', callback),
    onSessionGap: (callback: (value: unknown) => void) => adapter.listen('relay://session-gap', callback),
    onSessionReady: (callback: (value: unknown) => void) => adapter.listen('relay://session-ready', callback),
    onSessionSyncError: (callback: (value: unknown) => void) => adapter.listen('account://session-sync-error', callback),
    onSessionInteractionChanged: (callback: (value: unknown) => void) => adapter.listen('session-interaction-changed', callback),
    subscribeSession: (...args: unknown[]) => native.subscribe(...args),
    unsubscribeSession: native.unsubscribe,
    loadOlderSession: vi.fn(),
  } };
});

beforeEach(() => {
  vi.useFakeTimers();
  // Mock below the event module: all concurrent dynamic imports use the same bus.
  mockIPC(() => undefined, { shouldMockEvents: true });
  native.subscribe.mockClear(); native.unsubscribe.mockClear();
  activateSurface('local'); setActiveSurfaceDeviceId(null);
});
afterEach(() => {
  vi.restoreAllMocks();
  clearMocks();
  vi.clearAllTimers(); vi.useRealTimers();
  activateSurface('local'); setActiveSurfaceDeviceId(null);
});

it.each([true, false])('adopts only the target stream when records arrive before device commit: %s', async beforeCommit => {
  const { __TAURI_INTERNALS__ } = window as Window & {
    __TAURI_INTERNALS__: { invoke: (command: string, args?: { event?: string }) => Promise<unknown> };
  };
  const ipc = vi.spyOn(__TAURI_INTERNALS__, 'invoke');
  const oldView = vi.fn();
  const nativeAdapter = new TauriTransportAdapter();
  const unlistenOld = nativeAdapter.listen('session-record', oldView);
  prewarmRelaySessionHistory('peer', 'session');
  // RemoteConnectAPI waits for native registration before it requests replay.
  await Promise.all([nativeAdapter.waitForListenerRegistrations(), native.waitForFeeds()]);
  const emit = (name: string, source: string, payload: Record<string, unknown>) =>
    emitNative(name, { ...payload, __openbitfunSourceDeviceId: source });
  if (!beforeCommit) { activateSurface('peer'); setActiveSurfaceDeviceId('peer'); }
  await emit('session-record', 'other-peer', { sessionId: 'session', id: 'wrong-device' });
  await emit('relay://session-ready', 'other-peer', { sessionId: 'session', hasMore: true, cursor: 999, oldestSeq: 999 });
  await emit('session-record', 'peer', { sessionId: 'other-session', id: 'wrong-session' });
  await emit('session-record', 'peer', { sessionId: 'session', id: 'first-record' });
  await emit('relay://session-ready', 'peer', { sessionId: 'session', hasMore: false, cursor: 1, oldestSeq: 1 });
  if (beforeCommit) {
    expect(oldView).not.toHaveBeenCalled();
    activateSurface('peer'); setActiveSurfaceDeviceId('peer');
  }
  unlistenOld();
  const apply = vi.fn(); const ready = vi.fn();
  const history = new RelaySessionHistory('session', apply, ready, vi.fn());
  let outcome: unknown;
  const opening = history.open().then(() => { outcome = 'ready'; }, error => { outcome = error.name; });
  await vi.advanceTimersByTimeAsync(15_001);
  await opening;
  history.close();
  await nativeAdapter.disconnect();
  expect(outcome).toBe('ready');
  expect(apply.mock.calls).toEqual([[{ sessionId: 'session', id: 'first-record' }]]);
  expect(ready).toHaveBeenCalledOnce();
  expect(ready.mock.calls[0][0].cursor).toBe(1);
  const registrations = ipc.mock.calls.filter(([command]) => command === 'plugin:event|listen');
  for (const event of ['session-record', 'relay://session-ready']) {
    expect(registrations.filter(([, args]) => args?.event === event)).toHaveLength(1);
  }
  expect(native.subscribe).toHaveBeenCalledOnce();
  expect(native.unsubscribe).toHaveBeenCalledWith('warm-subscription');
});
