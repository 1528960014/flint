import { describe, expect, it, vi } from 'vitest';
import type { DaemonRpcClient } from '../../rpcClient';
import { createSshApi } from './ssh';

const conn = 'conn-a';
const row = { id: 'pf-a', connectionId: conn, direction: 'local', localHost: '127.0.0.1', localPort: 3000,
  remoteHost: '127.0.0.1', remotePort: 8080, activeConnections: 0, totalConnections: 0 };
function setup() {
  const invoke = vi.fn<DaemonRpcClient['invoke']>();
  return { invoke, sdk: createSshApi({ invoke: invoke as DaemonRpcClient['invoke'] }, { listen: vi.fn(), onStateChange: vi.fn() }) };
}

describe('SSH port records', () => {
  it('scopes probes and never exposes raw process arguments, stderr or claimed readiness', async () => {
    const { sdk, invoke } = setup();
    invoke.mockResolvedValueOnce([{ port: 8080, bindAddress: '*', process: 'server --token=private-marker' }])
      .mockResolvedValueOnce([{ ...row, lastError: 'private-marker', live: true }]);
    const ports = await sdk.listRemoteListeningPorts(conn);
    const forwards = await sdk.listPortForwards(conn);
    expect(ports).toEqual([{ port: 8080, bindAddress: '*' }]);
    expect(forwards[0]?.lastError).toBeTruthy();
    expect(forwards[0]).not.toHaveProperty('live');
    expect(JSON.stringify([ports, forwards])).not.toContain('private-marker');
    expect(invoke.mock.calls.map(([cmd, args]) => [cmd, args])).toEqual([
      ['ssh_list_remote_listening_ports', { connectionId: conn }], ['ssh_list_port_forwards', { connectionId: conn }],
    ]);
  });

  it('accepts the actual assigned port with an explicit fallback receipt, not proof of a tunnel', async () => {
    const { sdk, invoke } = setup();
    const input = { connectionId: conn, remotePort: 8080, localPort: 4000, token: 'private-marker' };
    invoke.mockResolvedValueOnce({ ...row, requestedLocalPort: 4000, connected: true });
    const result = await sdk.startPortForward(input);
    expect(result).toMatchObject({ localPort: 3000, requestedLocalPort: 4000 });
    expect(result).not.toHaveProperty('connected');
    expect(invoke.mock.calls[0]).toMatchObject(['ssh_start_port_forward', {
      request: { connectionId: conn, remotePort: 8080, localPort: 4000, exposeOnLan: false },
    }, { idempotent: false, quiet: true }]);
    expect(JSON.stringify(invoke.mock.calls[0]?.[1])).not.toContain('private-marker');
  });

  it.each([
    ['foreign connection', { ...row, connectionId: 'conn-b' }],
    ['unrequested LAN exposure', { ...row, localHost: '0.0.0.0' }],
    ['different destination', { ...row, remotePort: 80 }],
    ['unacknowledged fallback port', { ...row, localPort: 3001 }],
  ])('rejects a start receipt with %s', async (_label, result) => {
    const { sdk, invoke } = setup();
    invoke.mockResolvedValue(result);
    await expect(sdk.startPortForward({ connectionId: conn, remotePort: 8080, localPort: 3000 })).rejects.toThrow();
  });

  it.each([
    ['no record', []], ['foreign owner', [{ ...row, connectionId: 'conn-b' }]],
    ['ambiguous ID', [row, { ...row, connectionId: 'conn-b' }]], ['duplicate ID', [row, row]],
    ['same endpoints but different ID', [{ ...row, id: 'pf-a2' }]],
    ['not a local forward', [{ ...row, direction: 'remote' }]],
  ])('never issues global stop with %s', async (_label, list) => {
    const { sdk, invoke } = setup();
    invoke.mockResolvedValue(list);
    await expect(sdk.stopPortForward(conn, row.id)).rejects.toThrow();
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['ssh_list_port_forwards']);
  });

  it('rechecks exact ownership for each stop instead of trusting cached ID or port', async () => {
    const { sdk, invoke } = setup();
    invoke.mockResolvedValueOnce([row]).mockResolvedValueOnce(null).mockResolvedValueOnce([]);
    await sdk.stopPortForward(conn, row.id);
    await expect(sdk.stopPortForward(conn, row.id)).rejects.toThrow();
    expect(invoke.mock.calls.map(([cmd, args]) => [cmd, args])).toEqual([
      ['ssh_list_port_forwards', { connectionId: conn }], ['ssh_stop_port_forward', { forwardId: row.id }],
      ['ssh_list_port_forwards', { connectionId: conn }],
    ]);
  });
});
