import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElectronTransportAdapter } from './electron-adapter';
import { createTransportAdapter, detectEnvironment } from './index';
import { resetRuntimeSessionEventGateForTest } from '@/infrastructure/peer-device/runtimeSessionEventGate';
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
});
