import { describe, expect, it, vi } from 'vitest';
import type { DaemonRpcClient } from '../../rpcClient';
import { createPeerApi } from './peer';

function setup() {
  const invoke = vi.fn<DaemonRpcClient['invoke']>();
  return { api: createPeerApi({ invoke: invoke as DaemonRpcClient['invoke'] }), invoke };
}

const result = (value: unknown) => JSON.stringify({ resp: 'host_invoke_result', ok: true, value });
const pong = { ok: true, peer: true, device_id: 'host-A' };

describe('peer daemon contract', () => {
  it('addresses the selected host and identifies the controller in the ping', async () => {
    const { api, invoke } = setup();
    const signal = new AbortController().signal;
    invoke.mockResolvedValueOnce(result({ ...pong, host_type: 'cli', host_ui_ready: false,
      caller_attached: false, capabilities: { workspace_id_references_v1: true } }));
    await expect(api.ping('host-A', 'controller', signal)).resolves.toEqual({
      hostKind: 'cli', uiReady: false, workspaceIds: true, callerAttached: false,
    });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('account_device_rpc', expect.objectContaining({
      targetDeviceId: 'host-A', commandJson: expect.any(String),
    }), expect.objectContaining({ signal, idempotent: true }));
    expect(JSON.parse(String(invoke.mock.calls[0]?.[1]?.commandJson))).toEqual({
      cmd: 'host_invoke', command: 'peer_mode_ping', args: { controller_device_id: 'controller' },
    });
  });

  it.each([
    { reply: { ...pong, device_id: 'host-B' }, kind: 'identity' },
    { reply: { ok: true, peer: true }, kind: 'identity' },
    { reply: { ...pong, peer: false }, kind: 'protocol' },
    { reply: { ...pong, ok: false }, kind: 'protocol' },
  ])('rejects an unverified ping ($reply)', async ({ reply, kind }) => {
    const { api, invoke } = setup();
    invoke.mockResolvedValueOnce(result(reply));
    await expect(api.ping('host-A', 'controller')).rejects.toMatchObject({ kind });
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('distinguishes invalid authorization, host refusal and an offline transport', async () => {
    const { api, invoke } = setup();
    invoke.mockResolvedValueOnce(JSON.stringify({ resp: 'error', message: 'unauthorized' }))
      .mockResolvedValueOnce(JSON.stringify({ resp: 'host_invoke_result', ok: false, error: 'forbidden' }))
      .mockRejectedValueOnce({ kind: 'DISCONNECTED', message: 'relay offline' });
    for (const kind of ['auth', 'refused', 'offline']) {
      await expect(api.ping('host-A', 'controller')).rejects.toMatchObject({ kind });
    }
    expect(invoke.mock.calls.map(([name]) => name)).toEqual(Array(3).fill('account_device_rpc'));
  });

  it.each([
    { row: { workspaceKind: 'remote', sshHost: 'build-box' }, kind: 'scope' },
    { row: { connectionId: 'ssh-1', metadata: { remote_connection_id: 'ssh-2' } }, kind: 'identity' },
  ])('rejects incomplete or conflicting SSH identity instead of treating the root as local', async ({ row, kind }) => {
    const { api, invoke } = setup();
    invoke.mockResolvedValueOnce(result([{ id: 'repo', rootPath: '/work', ...row }]));
    await expect(api.catalog.opened('host-A')).rejects.toMatchObject({ kind });
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('creates and releases a controller-side subscription with non-replayable RPCs', async () => {
    const { api, invoke } = setup();
    invoke.mockResolvedValueOnce('sub-1').mockResolvedValueOnce(null);
    const id = await api.subscribe('host-A', 'session');
    expect(id).toBe('sub-1');
    await api.unsubscribe(id);
    const mutation = expect.objectContaining({ idempotent: false });
    expect(invoke.mock.calls).toEqual([
      ['account_subscribe_session', { request: { target_device_id: 'host-A', session_id: 'session' } }, mutation],
      ['account_unsubscribe_session', { request: { subscription_id: 'sub-1' } }, mutation],
    ]);
  });
});
