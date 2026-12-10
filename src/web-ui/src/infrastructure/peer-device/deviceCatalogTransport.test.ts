import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getTransportSurfaceId,
  PeerDeviceTransportAdapter,
  resetTransportAdapter,
  setTransportAdapter,
} from '@/infrastructure/api/adapters';
import { deviceCatalogLocalTransport, invokeOnDevice } from './deviceCatalogTransport';
import { activateSurface, resetDeviceSurfaceForTest } from './deviceSurface';
import { setActiveSurfaceDeviceId } from './deviceSurfaceRouting';

afterEach(() => vi.unstubAllGlobals());

it('keeps local catalog reads on the native Tauri bridge on a Tauri desktop', async () => {
  const workspaces = [{ id: 'tauri-workspace' }];
  const invoke = vi.fn().mockResolvedValue(workspaces);
  vi.stubGlobal('window', { __TAURI__: {}, __TAURI_INTERNALS__: { invoke } });
  // A different desktop window has its own cached catalog transport.
  vi.resetModules();
  const catalog = await import('./deviceCatalogTransport');

  await expect(catalog.invokeOnDevice(null, 'get_opened_workspaces')).resolves.toEqual(workspaces);
  expect(invoke.mock.calls.filter(([command]) => command === 'get_opened_workspaces')).toHaveLength(1);
});

describe('device catalog transport while Electron renders a peer', () => {
  const invoke = vi.fn();
  const unlisten = vi.fn();
  const listen = vi.fn(() => unlisten);
  const renderedPeerRpc = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('window', {
      __FLINT_DESKTOP_HOST__: { host: 'electron', protocolVersion: 1, transport: { invoke, listen } },
    });
    const peer = new PeerDeviceTransportAdapter('rendered-peer', renderedPeerRpc);
    activateSurface(peer.surfaceId, () => {
      setActiveSurfaceDeviceId(peer.surfaceId);
      setTransportAdapter(peer);
    });
  });

  afterEach(async () => {
    await deviceCatalogLocalTransport().disconnect();
    await resetTransportAdapter();
    setActiveSurfaceDeviceId(null);
    resetDeviceSurfaceForTest();
    vi.resetAllMocks();
  });

  it('reads this machine through the preload bridge without changing the rendered peer', async () => {
    const workspaces = [{ id: 'controller-workspace' }];
    const args = { request: {} };
    invoke.mockResolvedValueOnce(workspaces);

    await expect(invokeOnDevice(null, 'get_opened_workspaces', args)).resolves.toEqual(workspaces);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('get_opened_workspaces', args);
    expect(renderedPeerRpc).not.toHaveBeenCalled();
    expect(getTransportSurfaceId()).toBe('rendered-peer');
  });

  it('registers and releases the catalog invalidation listener on the Electron bridge', async () => {
    const local = deviceCatalogLocalTransport();
    const stop = local.listen('workspace-catalog-changed', vi.fn());
    await local.waitForListenerRegistrations?.();
    expect(listen).toHaveBeenCalledWith('workspace-catalog-changed', expect.any(Function));

    stop();
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it('reads an explicitly named background peer through its own host_invoke RPC', async () => {
    const workspaces = [{ id: 'background-workspace' }];
    invoke.mockResolvedValueOnce(JSON.stringify({ resp: 'host_invoke_result', ok: true, value: workspaces }));

    await expect(invokeOnDevice('background-peer', 'get_opened_workspaces')).resolves.toEqual(workspaces);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('account_device_rpc', {
      targetDeviceId: 'background-peer', commandJson: expect.any(String), timeoutMs: expect.any(Number),
    });
    expect(JSON.parse(invoke.mock.calls[0][1].commandJson)).toEqual({
      cmd: 'host_invoke', command: 'get_opened_workspaces', args: {},
    });
    expect(renderedPeerRpc).not.toHaveBeenCalled();
  });
});
