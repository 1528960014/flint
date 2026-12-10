import type { WorkspaceInfo } from '@/daemon-sdk/types/workspace';

export type SshFileRoute = { remote: true; connectionId: string };

export function fileExecution(ws: WorkspaceInfo): SshFileRoute | undefined {
  if (ws.kind !== 'remote') return;
  const raw = ws as unknown as Record<string, unknown>;
  const ids = new Set<string>();
  for (const row of [raw, raw.remote, ws.metadata, ws.identity]) {
    if (!row || typeof row !== 'object') continue;
    for (const key of ['connectionId', 'remoteConnectionId', 'connection_id', 'remote_connection_id']) {
      const id = Reflect.get(row, key);
      if (id == null) continue;
      if (typeof id !== 'string' || !id.trim()) throw Error('SSH 连接标识无效');
      ids.add(id);
    }
  }
  const [connectionId] = ids;
  if (ids.size !== 1 || !connectionId) throw Error('SSH 路由未绑定，不会改用本机文件');
  return { remote: true, connectionId };
}

/** The dedicated SSH browser has its own connection-bound commands. Registration
 * alone is not an attestation for generic workspace file commands on old hosts. */
export function bindWorkbenchFiles(ws: WorkspaceInfo, current: () => WorkspaceInfo | null | undefined) {
  const { id, rootPath, kind } = ws;
  if (!id || !rootPath) throw Error('未绑定文件所属工作区');
  if (fileExecution(ws)) throw Error('公共文件服务未验证此 SSH 路由。请在设置的 SSH 工作区中浏览远程文件。');
  const assertCurrent = () => {
    const live = current();
    if (!live || live.id !== id || live.rootPath !== rootPath || live.kind !== kind) {
      throw Error('文件所属工作区已变更');
    }
  };
  assertCurrent();
  return { key: JSON.stringify([id, rootPath, kind]), assertCurrent };
}
export type WorkbenchFiles = ReturnType<typeof bindWorkbenchFiles>;
