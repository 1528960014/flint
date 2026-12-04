import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { getActiveSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import { resolveSessionSceneTarget } from '@/app/services/sessionSceneTarget';
import { useSceneStore } from '@/app/stores/sceneStore';
import { getMiniAppSceneId } from './miniAppActivity';
import { useMiniAppStore } from './miniAppStore';

/** Binding belongs to the runner; the workbench session scene renders it. Never creates a session. */
export function resolveMiniAppConversation(appId: string, surfaceId = getActiveSurfaceId()) {
  if (surfaceId !== getActiveSurfaceId()) return;
  const claim = useMiniAppStore.getState().composerClaims[appId];
  if (!claim?.sessionId || claim.surfaceId !== surfaceId) return;
  const session = flowChatStore.getState().sessions.get(claim.sessionId);
  if (!session) return;
  return { ...resolveSessionSceneTarget(session, [], surfaceId) };
}

export function openMiniAppConversation(appId: string, surfaceId = getActiveSurfaceId()): boolean {
  const conversation = resolveMiniAppConversation(appId, surfaceId);
  if (!conversation?.sessionId) return false;
  useSceneStore.getState().openSessionScene(conversation);
  return true;
}

export function openMiniAppFromConversation(sessionId: string, surfaceId = getActiveSurfaceId()): void {
  if (surfaceId !== getActiveSurfaceId()) return;
  const session = flowChatStore.getState().sessions.get(sessionId);
  if (!session) return;
  for (const [appId, claim] of Object.entries(useMiniAppStore.getState().composerClaims)) {
    if (claim.sessionId === sessionId && claim.surfaceId === surfaceId) {
      useSceneStore.getState().openScene(getMiniAppSceneId(appId));
      return;
    }
  }
}
