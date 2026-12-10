import { describe, expect, it, vi } from 'vitest';
import type { DaemonRpcClient } from '@/daemon-sdk/rpcClient';
import { readConnectionServices } from '@/daemon-sdk/domains/remote-workspaces/serviceEvidence';
import { createSshStore } from './sshStore';
import type { SshConnectionInput, SshOpenedWorkspace, SshSavedConnection } from './sshStoreTypes';
import { probeRemotePty } from './probePty';
import type { terminalDomain } from '@/daemon-sdk/domains/terminal';
import type { TerminalSessionSummary } from '@/daemon-sdk/types/terminal';

const endpoint = { id: 'a', name: 'lab', host: 'ssh.example.test', port: 22, username: 'dev' };
const profile: SshSavedConnection = { ...endpoint, authType: { type: 'Agent' } };
const cfg: SshConnectionInput = { ...endpoint, auth: { type: 'Agent' } };
const ws: SshOpenedWorkspace = { connectionId: 'a', connectionName: 'lab', workspaceId: 'wa', remotePath: '/work' };

function ports() {
  return { listSaved: vi.fn(async () => [profile]), saveConnection: vi.fn(async () => {}),
    connect: vi.fn(async () => ({ success: true as const, connectionId: 'a' })),
    openWorkspace: vi.fn(async () => ws), readDir: vi.fn(async () => []),
    disconnect: vi.fn(async () => {}), deleteConnection: vi.fn(async () => {}),
    isConnected: vi.fn(async () => true), onTransportChange: vi.fn(() => () => {}),
  };
}
describe('independent SSH readiness evidence', () => {
  it('is_connected and a registered profile enable neither files nor PTY nor a forwarding tunnel', async () => {
    const api = ports();
    const store = createSshStore(api);
    await store.refresh();
    expect(store.getSnapshot().connected).toBe(false);
    await store.connect(cfg);
    await store.refresh();
    expect(api.isConnected).toHaveBeenCalledWith('a', undefined);
    expect(store.getSnapshot()).toMatchObject({ connected: true, connectionId: 'a', workspaceId: null,
      fileServiceReady: false, ptyReady: false, forwardingReady: false });
    await store.verifyFiles('a', '/work');
    expect(store.getSnapshot()).toMatchObject({ workspaceId: null, fileServiceReady: true, ptyReady: false, forwardingReady: false });
    await store.openWorkspace('a', '/work');
    expect(store.getSnapshot()).toMatchObject({ connectionId: 'a', workspaceId: 'wa', ptyReady: false });
    await expect(store.openWorkspace('b', '/work')).rejects.toThrow();
    api.isConnected.mockResolvedValue(false);
    await store.refresh();
    expect(store.getSnapshot()).toMatchObject({ connected: false, fileServiceReady: false, workspaceId: null });
  });
  it('ignores old host info, unrelated service adverts, stub flags and non-live port records', async () => {
    const invoke = vi.fn<DaemonRpcClient['invoke']>();
    const life = new AbortController();
    for (const raw of [{ hostname: 'lab' }, { id: 'pf', activeConnections: 1 }, { connectionId: 'b', services: {
      interactivePty: 'ready', portForwarding: 'live' } }, { connectionId: 'a', services: { portForwarding: 'registry-only' } }]) {
      invoke.mockResolvedValueOnce(raw);
      expect(await readConnectionServices('a', life.signal, { invoke: invoke as DaemonRpcClient['invoke'] })).toEqual({ ptyReady: false, forwardingReady: false });
    }
    invoke.mockResolvedValueOnce({ connectionId: 'a', services: { interactivePty: 'ready', portForwarding: 'live' } });
    expect(await readConnectionServices('a', life.signal, { invoke: invoke as DaemonRpcClient['invoke'] })).toEqual({ ptyReady: true, forwardingReady: true });
  });
  it('a PTY probe is bound to the workspace generation; it can never promote forwarding', async () => {
    let done!: () => void;
    const pty = vi.fn(() => Promise.resolve());
    const store = createSshStore(ports(), { pty });
    await store.connect(cfg); await store.openWorkspace('a', '/work');
    await expect(store.verifyPty!('a', 'someone-else')).rejects.toThrow();
    expect(pty).not.toHaveBeenCalled();
    await store.verifyPty!('a', 'wa');
    expect(store.getSnapshot()).toMatchObject({ ptyReady: true, forwardingReady: false, fileServiceReady: true });
    pty.mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
    const late = store.verifyPty!('a', 'wa');
    store.invalidate(); done();
    await expect(late).rejects.toThrow();
    expect(store.getSnapshot()).toMatchObject({ connectionId: null, connected: false, ptyReady: false });
  });
  it('probes the SSH-only terminal_create branch, checks initial cwd and closes exactly the minted ID', async () => {
    const paths = ['/controller', '/work'];
    const closeIds: string[] = [], created: string[] = [];
    const invoke = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'terminal_close') { closeIds.push(String(args.sessionId)); return null; }
      if (name !== 'terminal_create') throw new Error('Unexpected command');
      const request = args.request as Record<string, unknown>;
      // serde Option::None for hostWorkspaceTarget; Some + a connection ID is ConflictingTarget.
      if (request.hostWorkspaceTarget != null) throw new Error('ConflictingTarget');
      expect(request).toMatchObject({ connectionId: 'a', workspaceId: 'wa', workingDirectory: '/work' });
      const id = String(request.sessionId);
      created.push(id);
      return { id, status: 'Running', connectionId: 'a', workspaceId: 'wa', initialCwd: paths.shift(), cwd: '/work' };
    });
    vi.stubGlobal('__FLINT_DESKTOP_HOST__', { host: 'electron', transport: { invoke } });
    try {
      const probe = () => probeRemotePty({ connectionId: 'a', workspaceId: 'wa', rootPath: '/work' }, new AbortController().signal);
      await expect(probe()).rejects.toThrow();
      await expect(probe()).resolves.toBeUndefined();
      expect(new Set(created).size).toBe(2);
      expect(closeIds).toEqual(created);
    } finally { vi.unstubAllGlobals(); }
  });
  it('a legacy refusal or local PTY receipt cannot pass a scoped PTY probe', async () => {
    const create = vi.fn<typeof terminalDomain.create>().mockRejectedValueOnce(new Error('unsupported'));
    const close = vi.fn<typeof terminalDomain.close>().mockResolvedValue();
    const args = { connectionId: 'a', workspaceId: 'wa', rootPath: '/work' };
    const check = () => probeRemotePty(args, new AbortController().signal, { create, close });
    await expect(check()).rejects.toThrow();
    create.mockImplementationOnce(async request => ({ id: request.sessionId!, workspaceId: 'wa', alive: true } as TerminalSessionSummary));
    await expect(check()).rejects.toThrow();
    expect(create.mock.calls.map(([r]) => r.connectionId)).toEqual(['a', 'a']);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
