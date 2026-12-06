import { WorkspaceKind, type WorkspaceInfo } from '@/shared/types';
import { getWorkspaceDisplayName } from '@/infrastructure/contexts/WorkspaceContext';
import { scoreTextMatch } from '../searchMatching';
import type { GlobalSearchItem, GlobalSearchProvider } from '../types';

function recencyScore(index: number): number {
  return Math.max(60, 78 - index);
}

function collectSearchableWorkspaces(
  workspaces: readonly WorkspaceInfo[],
  assistantWorkspaces?: readonly WorkspaceInfo[],
): WorkspaceInfo[] {
  if (!assistantWorkspaces || assistantWorkspaces.length === 0) {
    return [...workspaces];
  }
  const byId = new Map<string, WorkspaceInfo>();
  for (const workspace of workspaces) {
    byId.set(workspace.id, workspace);
  }
  for (const assistant of assistantWorkspaces) {
    if (!byId.has(assistant.id)) {
      byId.set(assistant.id, assistant);
    }
  }
  return Array.from(byId.values());
}

export const entitySearchProvider: GlobalSearchProvider = {
  id: 'entities',
  groups: ['workspaces', 'assistants'],
  search: (request) => {
    if (request.scope !== 'all') return { items: [] };

    const strippedQuery = request.query.startsWith('@')
      ? request.query.slice(1).trim()
      : request.query;

    const ordered = collectSearchableWorkspaces(request.workspaces, request.assistantWorkspaces)
      .sort((left, right) =>
        (Date.parse(right.lastAccessed || right.openedAt) || 0)
        - (Date.parse(left.lastAccessed || left.openedAt) || 0)
      );
    const items: GlobalSearchItem[] = [];

    ordered.forEach((workspace, index) => {
      const assistant = workspace.workspaceKind === WorkspaceKind.Assistant;
      const title = getWorkspaceDisplayName(workspace);
      const score = strippedQuery
        ? scoreTextMatch(strippedQuery, [
            title,
            workspace.name,
            workspace.rootPath,
            workspace.description,
            workspace.identity?.name,
            ...(workspace.tags ?? []),
          ])
        : recencyScore(index);
      if (strippedQuery && score === 0) return;

      items.push({
        id: `${assistant ? 'assistant' : 'workspace'}:${workspace.id}`,
        providerId: 'entities',
        group: assistant ? 'assistants' : 'workspaces',
        title,
        subtitle: assistant ? workspace.description : workspace.rootPath,
        badge: workspace.connectionName,
        score,
        target: assistant
          ? { kind: 'assistant', workspaceId: workspace.id }
          : { kind: 'workspace', workspaceId: workspace.id },
      });
    });

    return { items };
  },
};
