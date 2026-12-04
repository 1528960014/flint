import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { flowChatStore } from '../store/FlowChatStore';
import { sessionOwningWorkspaceId } from '../utils/sessionOrdering';
import { openMainSession } from './sessionActivation';

export async function openBackgroundWorkerSession(sessionId: string, workspaceId?: string | null): Promise<void> {
  const scope = getActiveSurfaceScope();
  let session = flowChatStore.getState().sessions.get(sessionId);
  const ownerId = (session && sessionOwningWorkspaceId(session)) ?? workspaceId ?? undefined;
  if (!session || session.externalPlaceholder) {
    if (!ownerId) throw new Error(`Missing workspace for worker session ${sessionId}`);
    const available = await flowChatStore.ensurePersistedSessionMetadata(sessionId, ownerId);
    scope.assertCurrent('load worker session');
    if (!available) throw new Error(`Worker session ${sessionId} is unavailable`);
    session = flowChatStore.getState().sessions.get(sessionId);
  }
  await openMainSession(sessionId, {
    workspaceId: (session && sessionOwningWorkspaceId(session)) ?? ownerId,
    isCurrent: scope.isCurrent,
  });
  scope.assertCurrent('open worker session');
}
