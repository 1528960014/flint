import { describe, expect, it, vi } from 'vitest';
import { createRemoteWorkbenchRegistry } from './workbenchRegistry';
import type { DaemonRpcClient } from '../../rpcClient';

const ssh = { workspaceKind: 'remote', id: 'wA', connectionId: 'A', rootPath: '/project', name: 'project' };
describe('remote workbench catalog', () => {
  it('does not infer SSH ownership from a shared path, sshHost or a contradictory row', async () => {
    const invoke = vi.fn<DaemonRpcClient['invoke']>().mockResolvedValue([
      ssh, { ...ssh, id: 'wB', connectionId: 'B' }, { id: 'local', rootPath: '/project' },
      { ...ssh, id: 'unknown', connectionId: null, sshHost: 'dev' },
      { ...ssh, metadata: { remoteConnectionId: 'conflict' } },
      { ...ssh, remote: false },
    ]);
    const result = await createRemoteWorkbenchRegistry({ invoke: invoke as DaemonRpcClient['invoke'] }).recent();
    expect(result.map(r => [r.workspaceId, r.connectionId])).toEqual([['wA', 'A'], ['wB', 'B']]);
  });
  it('only hands off the registered workbench ID from a matching connection and exact root', async () => {
    const invoke = vi.fn<DaemonRpcClient['invoke']>().mockResolvedValueOnce(ssh)
      .mockResolvedValueOnce({ ...ssh, connectionId: 'B' }).mockResolvedValueOnce(null);
    const sdk = createRemoteWorkbenchRegistry({ invoke: invoke as DaemonRpcClient['invoke'] });
    const target = { connectionId: 'A', rootPath: '/project', connectionName: 'Dev' };
    expect((await sdk.register(target)).workspaceId).toBe('wA');
    expect(invoke.mock.calls[0]).toMatchObject(['open_remote_workspace',
      { request: { connectionId: 'A', remotePath: '/project' } }, { idempotent: false }]);
    await expect(sdk.register(target)).rejects.toThrow();
    await expect(sdk.register(target)).rejects.toThrow();
  });
});
