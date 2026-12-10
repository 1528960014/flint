import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { DaemonRpcClient } from '../../rpcClient';
import { createSshApi, type SshConnectionInput, type SshProfileInput, type SshServerInfo } from './ssh';

const endpoint = { id: 'conn-a', name: 'Dev', host: 'ssh.example.test', port: 22, username: 'tester' };
const marker = 'transient-test-marker';
function setup() {
  const invoke = vi.fn<DaemonRpcClient['invoke']>();
  return { invoke, sdk: createSshApi({ invoke: invoke as DaemonRpcClient['invoke'] }, { listen: vi.fn(), onStateChange: vi.fn() }) };
}

describe('SSH credential boundary', () => {
  it.each([
    [{ type: 'Password', password: marker }, { type: 'Password', password: '' }],
    [{ type: 'KeyboardInteractive', responses: [marker] }, { type: 'KeyboardInteractive', responses: [] }],
    [{ type: 'PrivateKey', keyPath: '/keys/id', certificatePath: '/keys/id-cert', passphrase: marker },
      { type: 'PrivateKey', keyPath: '/keys/id', certificatePath: '/keys/id-cert' }],
    [{ type: 'Agent', keyFingerprint: 'fp', fallbackKeyPath: '/keys/id', extra: marker },
      { type: 'Agent', keyFingerprint: 'fp', fallbackKeyPath: '/keys/id' }],
  ] as const)('saves only serde-compatible metadata for %j', async (inputAuth, wireAuth) => {
    const { sdk, invoke } = setup();
    invoke.mockResolvedValue(null);
    // TS structural typing alone does not remove extra fields from the actual JS object.
    const profile: SshProfileInput = { ...endpoint, auth: inputAuth };
    const wider = { ...profile, password: marker, options: { authTimeoutSecs: 3, connectTimeoutSecs: 3,
      authAttempts: 1, connectAttempts: 1, token: marker } };
    await sdk.saveConnection(wider);
    expect(invoke.mock.calls[0]).toMatchObject(['ssh_save_connection',
      { config: { ...endpoint, auth: wireAuth } }, { quiet: true, idempotent: false }]);
    const args = invoke.mock.calls[0]?.[1] as { config: SshConnectionInput };
    expect(args.config.auth).toEqual(wireAuth);
    expect(JSON.stringify(args)).not.toContain(marker);
  });

  it('does not return auth secrets or an opaque proxy command from the saved catalog', async () => {
    const { sdk, invoke } = setup();
    invoke.mockResolvedValue([{ ...endpoint, authType: { type: 'Password', password: marker },
      proxyCommand: marker, error: marker }]);
    const [row] = await sdk.listSaved();
    expect(row).toMatchObject({ ...endpoint, authType: { type: 'Password' }, hasProxyCommand: true });
    expect(JSON.stringify(row)).not.toContain(marker);
    const request = { ...endpoint, auth: { type: 'Password' as const, password: marker }, hasProxyCommand: true };
    await expect(sdk.connect(request)).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('sends transient auth to the explicit request, never back through a result or an RPC error', async () => {
    const { sdk, invoke } = setup();
    const config: SshConnectionInput = { ...endpoint, auth: { type: 'Password', password: marker } };
    invoke.mockResolvedValueOnce({ success: false, error: marker, config })
      .mockResolvedValueOnce({ success: false, stages: [{ id: marker, label: marker, success: false, error: marker }],
        serverInfo: { hostname: marker } })
      .mockRejectedValueOnce(Object.assign(new Error(marker), { data: config, cause: marker }));
    const receipt = await sdk.connect(config);
    const report = await sdk.testConnection(config);
    expect(receipt.success).toBe(false);
    expect(report.stages[0]?.success).toBe(false);
    expect(JSON.stringify([receipt, report])).not.toContain(marker);
    expect(invoke.mock.calls[0]).toMatchObject(['ssh_connect', { config }, { quiet: true, idempotent: false }]);
    const error = await sdk.testConnection(config).then(() => null, e => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).not.toContain(marker);
    expect(error?.cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain(marker);
  });
});

describe('SSH capability and identity evidence', () => {
  it('reads only typed server metadata for the explicit connection; null is not readiness', async () => {
    const { sdk, invoke } = setup();
    const info: SshServerInfo = { osType: 'Linux', hostname: 'dev.example.test', homeDir: '/home/test' };
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...info, debug: marker })
      .mockResolvedValueOnce({ ...info, hostname: 'banner\n' + marker })
      .mockResolvedValueOnce({ ...info, homeDir: 'ssh://test:' + marker + '@example.test/' });
    const signal = new AbortController().signal;
    const absent = sdk.getServerInfo(endpoint.id, signal);
    expectTypeOf(absent).toEqualTypeOf<Promise<SshServerInfo | null>>();
    await expect(absent).resolves.toBeNull();
    expect(invoke.mock.calls[0]).toMatchObject(['ssh_get_server_info', { connectionId: endpoint.id },
      { signal, idempotent: false, quiet: true }]);
    await expect(sdk.getServerInfo(endpoint.id)).resolves.toEqual(info);
    await expect(sdk.getServerInfo(endpoint.id)).rejects.toThrow('SSH 参数或宿主回执无效');
    await expect(sdk.getServerInfo(endpoint.id)).rejects.toThrow('SSH 参数或宿主回执无效');
  });

  it('rejects local simulation, unproved remote Docker exec and implicit local discovery before RPC', async () => {
    const { sdk, invoke } = setup();
    const config = { ...endpoint, auth: { type: 'None' as const } };
    const container = { name: 'app', local: false, access: 'docker-exec' as const,
      dockerPath: 'docker', shell: 'sh', interactive: false };
    await expect(sdk.connect({ ...config, host: 'local' })).rejects.toThrow();
    await expect(sdk.testConnection({ ...config, host: 'localhost' })).rejects.toThrow();
    await expect(sdk.connect({ ...config, container })).rejects.toThrow();
    await expect(sdk.listDockerContainers({ ...config, host: '' })).rejects.toThrow();
    await expect(sdk.listDockerContainers({ ...config, wsl: { distribution: 'test' } })).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('never promotes a connection receipt to service readiness or opens a mismatched workspace', async () => {
    const { sdk, invoke } = setup();
    const config = { ...endpoint, auth: { type: 'Agent' as const } };
    invoke.mockResolvedValueOnce({ success: true, connectionId: 'conn-b' })
      .mockResolvedValueOnce({ success: true, connectionId: endpoint.id, serverInfo: { banner: marker },
        ptyReady: true, forwardingReady: true, fileServiceReady: true })
      .mockResolvedValueOnce([]).mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ workspaceId: 'w-b', connectionId: 'conn-b', connectionName: 'Dev', remotePath: '/work' });
    await expect(sdk.connect(config)).rejects.toThrow();
    await expect(sdk.connect(config)).resolves.toEqual({ success: true, connectionId: endpoint.id });
    await expect(sdk.openWorkspace(endpoint.id, '/work')).rejects.toThrow();
    expect(invoke.mock.calls.slice(2).map(([cmd, args]) => [cmd, args])).toEqual([
      ['remote_read_dir', { connectionId: endpoint.id, path: '/work/' }],
      ['remote_open_workspace', { connectionId: endpoint.id, remotePath: '/work' }],
      ['remote_get_workspace_info', undefined],
    ]);
  });
});
