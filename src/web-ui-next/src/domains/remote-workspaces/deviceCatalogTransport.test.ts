import { describe, expect, it, vi } from 'vitest';
import { createPeerApi, type PeerApi } from '@/daemon-sdk/domains/remote-workspaces/peer';
import type { DaemonRpcClient } from '@/daemon-sdk/rpcClient';
import { deviceCatalogTransport } from './deviceCatalogTransport';
import { createPeerSurface } from './peerScope';

const result = (value: unknown) => JSON.stringify({ resp: 'host_invoke_result', ok: true, value });
const peer = (deviceId: string) => ({ kind: 'peer' as const, deviceId });
const workspace = { id: 'repo', name: 'Repo', rootPath: '/work/repo' };

describe('device catalog transport', () => {
  it('pages read-only on the selected device, even with identical workspace, root and session IDs', async () => {
    const invoke = vi.fn<DaemonRpcClient['invoke']>();
    const api = createPeerApi({ invoke: invoke as DaemonRpcClient['invoke'] });
    const open = (id: string) => deviceCatalogTransport(api, peer(id), 'controller', new AbortController().signal, () => {});
    const a = open('A');
    const b = open('B');
    for (const [id, lease] of [['A', a], ['B', b]] as const) {
      // A negotiates workspace IDs; B is a legacy SSH host with identity in metadata.
      invoke.mockResolvedValueOnce(result({ ok: true, peer: true, device_id: id,
        ...(id === 'A' ? { capabilities: { workspace_id_references_v1: true } } : {}) }))
        .mockResolvedValueOnce(result([{ ...workspace, metadata: { remote_connection_id: 'ssh-' + id, ssh_host: 'build' } }]));
      await expect(lease.listWorkspaces()).resolves.toEqual([{
        workspaceId: 'repo', name: 'Repo', rootPath: '/work/repo',
        surface: { control: peer(id), execution: { kind: 'ssh', connectionId: 'ssh-' + id, sshHost: 'build' } },
      }]);
      invoke.mockResolvedValueOnce(result({ sessions: [{ session_id: 'same', sessionName: id }, { sessionId: 'sub_child' }],
        hasMore: true, nextCursor: 'cursor-' + id, totalTopLevelCount: 2, catalogRevision: 'v1' }));
      await expect(lease.listHistory('repo')).resolves.toEqual({
        sessions: [{ sessionId: 'same', title: id, updatedAt: null }], nextCursor: 'cursor-' + id, total: 2, reset: false,
      });
    }
    await expect(b.listHistory('repo', 'cursor-A')).rejects.toMatchObject({ kind: 'scope' });
    await expect(a.listHistory('other', 'cursor-A')).rejects.toMatchObject({ kind: 'scope' });

    for (const [id, lease] of [['B', b], ['A', a]] as const) {
      invoke.mockResolvedValueOnce(result({ sessions: [], hasMore: false, catalogRevision: 'v1' }));
      await expect(lease.listHistory('repo', 'cursor-' + id)).resolves.toMatchObject({ nextCursor: null });
      await expect(lease.listHistory('repo', 'cursor-' + id)).rejects.toMatchObject({ kind: 'scope' });
      lease.dispose();
    }

    const ping = (id: string) => [id, 'peer_mode_ping', { controller_device_id: 'controller' }];
    const opened = (id: string) => [id, 'get_opened_workspaces', { request: {} }];
    const page = (id: string, cursor?: string) => [id, 'list_persisted_sessions_page', { request: {
      ...(id === 'A' ? { workspace_id: 'repo' } : { workspace_path: '/work/repo', remote_connection_id: 'ssh-B', remote_ssh_host: 'build' }),
      limit: 20, ...(cursor ? { cursor } : {}),
    } }];
    expect(invoke.mock.calls.map(([name, args, options]) => {
      expect(name).toBe('account_device_rpc');
      expect(options?.idempotent).toBe(true);
      const command = JSON.parse(String(args?.commandJson));
      expect(command.cmd).toBe('host_invoke');
      return [args?.targetDeviceId, command.command, command.args];
    })).toEqual([ping('A'), opened('A'), page('A'), ping('B'), opened('B'), page('B'),
      page('B', 'cursor-B'), page('A', 'cursor-A')]);
  });

  it('requires an explicit reset before accepting a changed catalog revision on a continuation', async () => {
    const invoke = vi.fn<DaemonRpcClient['invoke']>();
    const lease = deviceCatalogTransport(createPeerApi({ invoke: invoke as DaemonRpcClient['invoke'] }), { kind: 'local' }, 'controller',
      new AbortController().signal, () => {});
    invoke.mockResolvedValueOnce([workspace])
      .mockResolvedValueOnce({ sessions: [], hasMore: true, nextCursor: 'next', catalogRevision: 'r1' })
      .mockResolvedValueOnce({ sessions: [], hasMore: false, catalogRevision: 'r2' })
      .mockResolvedValueOnce({ sessions: [], hasMore: false, catalogRevision: 'r2', catalogReset: true });
    await lease.listWorkspaces();
    await lease.listHistory('repo');
    await expect(lease.listHistory('repo', 'next')).rejects.toMatchObject({ kind: 'protocol' });
    await expect(lease.listHistory('repo', 'next')).resolves.toMatchObject({ reset: true, nextCursor: null });
    lease.dispose();
  });

  it('discards a page from a released epoch even after returning to the same peer', async () => {
    const surface = createPeerSurface();
    const page = vi.fn<PeerApi['catalog']['page']>();
    const api = { ping: vi.fn<PeerApi['ping']>().mockResolvedValue({
      hostKind: 'cli', uiReady: true, workspaceIds: true, callerAttached: null,
    }), catalog: { opened: vi.fn<PeerApi['catalog']['opened']>().mockResolvedValue([{ ...workspace, connectionId: null }]), page } };
    const activate = () => {
      const scope = surface.activate(peer('A'));
      return deviceCatalogTransport(api, scope.control, 'controller', scope.signal, scope.assertCurrent);
    };
    const old = activate();
    await old.listWorkspaces();
    const empty = { sessions: [], nextCursor: null, revision: 'r', reset: false, total: null };
    let finish!: () => void;
    page.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ...empty, nextCursor: 'stale' });
    }));
    const pending = old.listHistory('repo');
    surface.activate(peer('B'));
    const current = activate();
    await current.listWorkspaces();
    page.mockResolvedValueOnce({ ...empty, nextCursor: 'current' });
    await current.listHistory('repo');
    finish();
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
    await expect(current.listHistory('repo', 'stale')).rejects.toMatchObject({ kind: 'scope' });
    page.mockResolvedValueOnce(empty);
    await expect(current.listHistory('repo', 'current')).resolves.toMatchObject({ nextCursor: null });
    expect(page).toHaveBeenCalledTimes(3);
    current.dispose();
  });
});
