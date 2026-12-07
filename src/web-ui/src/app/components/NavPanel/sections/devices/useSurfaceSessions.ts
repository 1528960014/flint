import { useCallback, useRef, useSyncExternalStore } from 'react';
import { getActiveSurfaceId, onSurfaceActivated, type DeviceSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import type { Session } from '@/flow_chat/types/flow-chat';

function buildSurfaceSessionsMetadataKey(sessions: ReadonlyMap<string, Session>): string {
  if (sessions.size === 0) return '0';
  const parts: string[] = [String(sessions.size)];
  sessions.forEach((session, id) => {
    parts.push(
      `${id}:${session.title ?? ''}:${session.titleStatus ?? ''}:${session.status}:${session.persistedStatus ?? ''}:${session.workspaceId ?? ''}:${session.parentSessionId ?? ''}:${session.lastFinishedAt ?? 0}:${session.createdAt ?? 0}:${session.needsUserAttention ? 1 : 0}:${session.config?.agentType ?? ''}`,
    );
  });
  return parts.join('|');
}

/** A surface's sessions; re-renders on seeding and sidebar-relevant session metadata changes (ignoring 60Hz streaming text chunks). */
export function useSurfaceSessions(surfaceId: DeviceSurfaceId): ReadonlyMap<string, Session> {
  const snapshotRef = useRef<{ key: string; map: ReadonlyMap<string, Session> } | null>(null);

  const subscribe = useCallback((notify: () => void) => {
    const unsubscribeSurface = flowChatStore.subscribeSurfaceSessions(changed => { if (changed === surfaceId) notify(); });
    // Sidebar lists only depend on session list membership and display metadata,
    // never on in-turn streaming text deltas. Use selector subscription so 60Hz
    // streaming does not re-sort and re-render BackgroundSessionList.
    const unsubscribeActive = typeof flowChatStore.subscribeSelector === 'function'
      ? flowChatStore.subscribeSelector(
          () => (getActiveSurfaceId() === surfaceId
            ? buildSurfaceSessionsMetadataKey(flowChatStore.getSurfaceSessions(surfaceId))
            : ''),
          notify,
        )
      : flowChatStore.subscribe(() => { if (getActiveSurfaceId() === surfaceId) notify(); });
    const unsubscribeActivation = onSurfaceActivated(notify);
    return () => { unsubscribeSurface(); unsubscribeActive(); unsubscribeActivation(); };
  }, [surfaceId]);

  const read = useCallback(() => {
    const current = flowChatStore.getSurfaceSessions(surfaceId);
    const key = buildSurfaceSessionsMetadataKey(current);
    if (snapshotRef.current && snapshotRef.current.key === key) {
      return snapshotRef.current.map;
    }
    snapshotRef.current = { key, map: current };
    return current;
  }, [surfaceId]);

  return useSyncExternalStore(subscribe, read, read);
}
