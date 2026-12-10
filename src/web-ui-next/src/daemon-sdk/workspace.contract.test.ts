import { expect, it, vi } from 'vitest';
import { createWorkspaceDomain } from './domains/workspace';
import type { DaemonRpcClient } from './rpcClient';

it('uses the filesystem handler operand names and carries the same scope on every mutation', async () => {
  const invoke = vi.fn().mockResolvedValue(null);
  const fs = createWorkspaceDomain({ invoke } as unknown as DaemonRpcClient);
  const scope = { workspaceId: 'ssh-one', workspacePath: '/work' };
  await fs.writeFileContent('a', 'new content', scope);
  await fs.renameFile('a', 'b', scope);
  await fs.deleteFile('b', scope);
  expect(invoke.mock.calls.map(([cmd, args]) => [cmd, args])).toEqual([
    ['write_file_content', { ...scope, filePath: 'a', content: 'new content' }],
    ['rename_file', { ...scope, oldPath: 'a', newPath: 'b' }],
    ['delete_file', { ...scope, path: 'b' }],
  ]);
  await expect(fs.readFileContent('b', scope)).rejects.toThrow('Missing file content');
  invoke.mockResolvedValueOnce('');
  expect((await fs.readFileContent('b', scope)).content).toBe('');
});

it('projects the workspaceKind on mutation responses and reopens a recent project by identity', async () => {
  const invoke = vi.fn().mockResolvedValue({ id: 'old', rootPath: '/remote/work', name: 'Repo', workspaceKind: 'remote' });
  const fs = createWorkspaceDomain({ invoke } as unknown as DaemonRpcClient);
  await expect(fs.openById('old')).resolves.toMatchObject({ kind: 'remote' });
  expect(invoke).toHaveBeenCalledWith('open_workspace', { workspaceId: 'old' }, expect.objectContaining({ idempotent: false }));
});

it.each([{ workspaceType: 'remoteProject' }, { metadata: { remoteConnectionId: 'ssh' } }, { remote: {} }])(
  'recognizes SSH ownership without workspaceKind: %j', async legacy => {
    const invoke = vi.fn().mockResolvedValue({ id: 'ssh', rootPath: '/same', ...legacy });
    await expect(createWorkspaceDomain({ invoke } as unknown as DaemonRpcClient).openById('ssh')).resolves.toMatchObject({ kind: 'remote' });
  },
);
