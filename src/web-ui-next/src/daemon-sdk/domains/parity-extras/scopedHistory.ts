import { sessionsDomain } from '../sessions';
import type { SessionMetadata } from '../../types/session';

type Scope = { workspaceId: string; workspacePath: string };
type Reads = Pick<typeof sessionsDomain, 'restoreView' | 'loadMetadata'>;

/** restore_session_view returns build_session_info_value, not necessarily the
 * persisted metadata record. Fill missing ownership with a scoped metadata
 * read; never let that read override a conflicting view or another session. */
export async function readScopedHistory(scope: Scope, sessionId: string, check: () => void,
  signal?: AbortSignal, tailTurnCount?: number, api: Reads = sessionsDomain) {
  const verify = () => { signal?.throwIfAborted(); check(); };
  const consistent = (m?: SessionMetadata | null) => m?.sessionId === sessionId && !m.archived &&
    (!m.workspaceId || m.workspaceId === scope.workspaceId) && (!m.workspacePath || m.workspacePath === scope.workspacePath);
  verify();
  const view = await api.restoreView(sessionId, signal, scope, tailTurnCount);
  verify();
  let metadata = view.metadata;
  if (!metadata || !consistent(metadata) || (view.turnCatalog && view.turnCatalog.sessionId !== sessionId) ||
      (view.runtimeEventSnapshot && view.runtimeEventSnapshot.sessionId !== sessionId)) throw Error('历史回执不属于当前会话');
  if (!metadata.workspaceId && !metadata.workspacePath) {
    const persisted = await api.loadMetadata(sessionId, signal, scope);
    verify();
    if (!persisted || !consistent(persisted) || (!persisted.workspaceId && !persisted.workspacePath))
      throw Error('未能确认历史回合所属工作区');
    metadata = persisted;
  }
  return { ...view, metadata };
}
