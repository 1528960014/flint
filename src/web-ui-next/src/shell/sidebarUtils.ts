import { createContext } from 'react';
import type { SessionMetadata } from '@/daemon-sdk/types/session';
import { matchesSessionWorkspace } from '@/domains/stores/sessionCatalogStore';

export const RailInteractive = createContext(true);

export function filterSessionBucket(
  ids: readonly string[],
  sessionsById: Record<string, SessionMetadata>,
  workspacePath: string | null,
  workspaceId: string | null,
  filterText: string,
  listed: (session: SessionMetadata) => boolean,
): SessionMetadata[] {
  const q = filterText.trim().toLowerCase();
  return ids
    .map(id => sessionsById[id])
    .filter((session): session is SessionMetadata => {
      if (!session || !listed(session)) return false;
      if (!matchesSessionWorkspace(session, workspacePath, workspaceId)) {
        return false;
      }
      if (!q) return true;
      return session.title.toLowerCase().includes(q);
    });
}
