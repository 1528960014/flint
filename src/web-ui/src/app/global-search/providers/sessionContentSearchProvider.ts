import { sessionAPI } from '@/infrastructure/api/service-api/SessionAPI';
import { getWorkspaceDisplayName } from '@/infrastructure/contexts/WorkspaceContext';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { resolveSessionRelationship } from '@/flow_chat/utils/sessionMetadata';
import { sessionOwningWorkspaceId } from '@/flow_chat/utils/sessionOrdering';
import type { Session } from '@/flow_chat/types/flow-chat';
import type { WorkspaceInfo } from '@/shared/types';
import { scoreTextMatch } from '../searchMatching';
import type {
  GlobalSearchItem,
  GlobalSearchProvider,
  GlobalSearchProviderDiagnostic,
} from '../types';

const DEFAULT_RECENT_SESSION_LIMIT = 5;

function collectSearchWorkspaces(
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

function formatRelativeTime(timestampMs: number | undefined, locale?: string): string | undefined {
  if (!timestampMs || !Number.isFinite(timestampMs) || timestampMs <= 0) return undefined;
  const deltaMs = Math.max(0, Date.now() - timestampMs);
  const isZh = (locale ?? '').toLowerCase().startsWith('zh');
  const minuteMs = 60_000;
  const hourMs = 3_600_000;
  const dayMs = 86_400_000;

  if (deltaMs < minuteMs) return isZh ? '刚刚' : 'Just now';
  if (deltaMs < hourMs) {
    const mins = Math.floor(deltaMs / minuteMs);
    return isZh ? `${mins} 分钟前` : `${mins}m ago`;
  }
  if (deltaMs < dayMs) {
    const hours = Math.floor(deltaMs / hourMs);
    return isZh ? `${hours} 小时前` : `${hours}h ago`;
  }
  const days = Math.floor(deltaMs / dayMs);
  if (days === 1) return isZh ? '昨天' : 'Yesterday';
  if (days < 7) return isZh ? `${days} 天前` : `${days}d ago`;
  const date = new Date(timestampMs);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function formatSessionContext(workspaceLabel: string, updatedAtMs?: number, locale?: string): string {
  const relative = formatRelativeTime(updatedAtMs, locale);
  if (workspaceLabel && relative) return `${workspaceLabel} · ${relative}`;
  return workspaceLabel || relative || '';
}

function isSearchableMemorySession(session: Session): boolean {
  if (session.isTransient || session.persistedStatus === 'archived') return false;
  if (session.sessionKind === 'subagent') return false;
  return true;
}

function extractSessionPreview(session: Session): string | undefined {
  for (let i = session.dialogTurns.length - 1; i >= 0; i -= 1) {
    const turn = session.dialogTurns[i];
    const userText = turn.userMessage?.content?.trim();
    if (userText) return userText.slice(0, 140);
  }
  return undefined;
}

function buildSnippet(text: string, query: string): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (trimmed.length <= 140) return trimmed;
  const lower = trimmed.toLowerCase();
  const needle = query.trim().toLowerCase();
  const hitIndex = needle ? lower.indexOf(needle) : -1;
  if (hitIndex < 0) return `${trimmed.slice(0, 137)}…`;
  const start = Math.max(0, hitIndex - 36);
  const end = Math.min(trimmed.length, start + 140);
  return `${start > 0 ? '…' : ''}${trimmed.slice(start, end)}${end < trimmed.length ? '…' : ''}`;
}

function resolveSessionWorkspace(
  session: Session,
  workspacesById: ReadonlyMap<string, WorkspaceInfo>,
  workspacesByPath: ReadonlyMap<string, WorkspaceInfo>,
): WorkspaceInfo | undefined {
  const owningId = sessionOwningWorkspaceId(session);
  if (owningId && workspacesById.has(owningId)) {
    return workspacesById.get(owningId);
  }
  const normalizedPath = (session.workspacePath || session.config?.workspacePath || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
  return normalizedPath ? workspacesByPath.get(normalizedPath) : undefined;
}

function buildRecentMemorySessionItems(
  workspaces: readonly WorkspaceInfo[],
  limit: number,
  locale: string | undefined,
  t: (key: string, options?: Record<string, unknown>) => string,
): GlobalSearchItem[] {
  const state = flowChatStore.getState();
  if (!state?.sessions || state.sessions.size === 0) return [];

  const workspacesById = new Map(workspaces.map(ws => [ws.id, ws]));
  const workspacesByPath = new Map(
    workspaces.map(ws => [ws.rootPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(), ws]),
  );

  const candidates = Array.from(state.sessions.values())
    .filter(session => isSearchableMemorySession(session) && !resolveSessionRelationship(session).parentSessionId)
    .map((session) => {
      const workspace = resolveSessionWorkspace(session, workspacesById, workspacesByPath);
      const workspaceId = workspace?.id ?? sessionOwningWorkspaceId(session);
      const workspacePath = workspace?.rootPath ?? session.workspacePath ?? session.config?.workspacePath ?? '';
      return { session, workspace, workspaceId, workspacePath };
    })
    .filter((entry): entry is {
      session: Session;
      workspace: WorkspaceInfo | undefined;
      workspaceId: string;
      workspacePath: string;
    } => Boolean(entry.workspaceId))
    .sort((left, right) => {
      const leftActive = left.session.sessionId === state.activeSessionId ? 1 : 0;
      const rightActive = right.session.sessionId === state.activeSessionId ? 1 : 0;
      if (rightActive !== leftActive) return rightActive - leftActive;
      const leftTime = Math.max(left.session.lastActiveAt ?? 0, left.session.createdAt ?? 0);
      const rightTime = Math.max(right.session.lastActiveAt ?? 0, right.session.createdAt ?? 0);
      return rightTime - leftTime;
    })
    .slice(0, limit);

  return candidates.map(({ session, workspace, workspaceId, workspacePath }, index) => {
    const workspaceLabel = workspace ? getWorkspaceDisplayName(workspace) : '';
    const title = session.title?.trim() || t('nav.search.untitledSession');
    const preview = extractSessionPreview(session);
    const updatedAtMs = Math.max(session.lastActiveAt ?? 0, session.createdAt ?? 0);
    return {
      id: `session:${workspaceId}:${session.sessionId}:title`,
      providerId: 'session-content',
      group: 'sessions',
      title,
      subtitle: preview || (workspaceLabel ? t('nav.search.sessionWorkspaceHint', { workspace: workspaceLabel }) : undefined),
      context: formatSessionContext(workspaceLabel, updatedAtMs, locale),
      badge: session.sessionId === state.activeSessionId ? t('nav.search.badges.currentSession') : undefined,
      score: Math.max(60, 95 - index * 2),
      target: {
        kind: 'session',
        sessionId: session.sessionId,
        workspaceId,
        workspacePath,
        remoteConnectionId: workspace?.connectionId ?? session.remoteConnectionId,
        remoteSshHost: workspace?.sshHost ?? session.remoteSshHost,
      },
    };
  });
}

function searchInMemorySessions(
  query: string,
  scope: string,
  workspaces: readonly WorkspaceInfo[],
  locale: string | undefined,
  t: (key: string, options?: Record<string, unknown>) => string,
): GlobalSearchItem[] {
  const state = flowChatStore.getState();
  if (!state?.sessions || state.sessions.size === 0) return [];

  const workspacesById = new Map(workspaces.map(ws => [ws.id, ws]));
  const workspacesByPath = new Map(
    workspaces.map(ws => [ws.rootPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(), ws]),
  );

  const items: GlobalSearchItem[] = [];
  for (const session of state.sessions.values()) {
    if (!isSearchableMemorySession(session)) continue;
    const workspace = resolveSessionWorkspace(session, workspacesById, workspacesByPath);
    const workspaceId = workspace?.id ?? sessionOwningWorkspaceId(session);
    if (!workspaceId) continue;
    const workspacePath = workspace?.rootPath ?? session.workspacePath ?? session.config?.workspacePath ?? '';
    const workspaceLabel = workspace ? getWorkspaceDisplayName(workspace) : '';
    const title = session.title?.trim() || t('nav.search.untitledSession');
    const updatedAtMs = Math.max(session.lastActiveAt ?? 0, session.createdAt ?? 0);

    const titleScore = scoreTextMatch(query, [title, workspaceLabel, session.sessionId]);
    if (titleScore > 0) {
      items.push({
        id: `session:${workspaceId}:${session.sessionId}:title`,
        providerId: 'session-content',
        group: 'sessions',
        title,
        subtitle: extractSessionPreview(session)
          || (workspaceLabel ? t('nav.search.sessionWorkspaceHint', { workspace: workspaceLabel }) : undefined),
        context: formatSessionContext(workspaceLabel, updatedAtMs, locale),
        badge: session.sessionId === state.activeSessionId ? t('nav.search.badges.currentSession') : undefined,
        score: titleScore,
        target: {
          kind: 'session',
          sessionId: session.sessionId,
          workspaceId,
          workspacePath,
          remoteConnectionId: workspace?.connectionId ?? session.remoteConnectionId,
          remoteSshHost: workspace?.sshHost ?? session.remoteSshHost,
        },
      });
    }

    if (scope === 'sessions') continue;

    for (let turnIdx = 0; turnIdx < session.dialogTurns.length; turnIdx += 1) {
      const turn = session.dialogTurns[turnIdx];
      const userText = turn.userMessage?.content?.trim() ?? '';
      const userScore = userText ? scoreTextMatch(query, [userText]) : 0;
      if (userScore > 0) {
        items.push({
          id: `session:${workspaceId}:${session.sessionId}:${turn.id}`,
          providerId: 'session-content',
          group: 'messages',
          title,
          subtitle: buildSnippet(userText, query),
          context: formatSessionContext(workspaceLabel, turn.startTime ?? updatedAtMs, locale),
          badge: t('nav.search.badges.userMessage'),
          score: Math.min(92, userScore),
          target: {
            kind: 'session',
            sessionId: session.sessionId,
            workspaceId,
            workspacePath,
            remoteConnectionId: workspace?.connectionId ?? session.remoteConnectionId,
            remoteSshHost: workspace?.sshHost ?? session.remoteSshHost,
            turnId: turn.id,
            turnIndex: turnIdx + 1,
          },
        });
        continue;
      }

      const assistantText = turn.modelRounds
        .flatMap(round => round.items)
        .flatMap(item => (item.type === 'text' && typeof item.content === 'string' ? [item.content] : []))
        .join(' ')
        .trim();
      const assistantScore = assistantText ? scoreTextMatch(query, [assistantText]) : 0;
      if (assistantScore > 0) {
        items.push({
          id: `session:${workspaceId}:${session.sessionId}:${turn.id}`,
          providerId: 'session-content',
          group: 'messages',
          title,
          subtitle: buildSnippet(assistantText, query),
          context: formatSessionContext(workspaceLabel, turn.endTime ?? turn.startTime ?? updatedAtMs, locale),
          badge: t('nav.search.badges.assistantMessage'),
          score: Math.min(86, assistantScore),
          target: {
            kind: 'session',
            sessionId: session.sessionId,
            workspaceId,
            workspacePath,
            remoteConnectionId: workspace?.connectionId ?? session.remoteConnectionId,
            remoteSshHost: workspace?.sshHost ?? session.remoteSshHost,
            turnId: turn.id,
            turnIndex: turnIdx + 1,
          },
        });
      }
    }
  }
  return items;
}

function sessionHitItem(
  workspace: WorkspaceInfo,
  hit: Awaited<ReturnType<typeof sessionAPI.searchSessionContent>>['hits'][number],
  locale: string | undefined,
  t: (key: string, options?: Record<string, unknown>) => string,
): GlobalSearchItem {
  const message = hit.kind === 'message';
  const workspaceLabel = getWorkspaceDisplayName(workspace);
  return {
    id: `session:${workspace.id}:${hit.sessionId}:${hit.turnId ?? hit.matchedField}`,
    providerId: 'session-content',
    group: message ? 'messages' : 'sessions',
    title: hit.sessionTitle?.trim() || t('nav.search.untitledSession'),
    subtitle: hit.snippet || t('nav.search.sessionWorkspaceHint', { workspace: workspaceLabel }),
    context: formatSessionContext(workspaceLabel, hit.updatedAtMs, locale),
    badge: message
      ? t(hit.matchedField === 'user_message'
          ? 'nav.search.badges.userMessage'
          : 'nav.search.badges.assistantMessage')
      : undefined,
    score: hit.score,
    target: {
      kind: 'session',
      sessionId: hit.sessionId,
      workspaceId: workspace.id,
      workspacePath: workspace.rootPath,
      remoteConnectionId: workspace.connectionId,
      remoteSshHost: workspace.sshHost,
      turnId: hit.turnId,
      turnIndex: hit.turnIndex === undefined ? undefined : hit.turnIndex + 1,
    },
  };
}

export const sessionContentSearchProvider: GlobalSearchProvider = {
  id: 'session-content',
  groups: ['messages', 'sessions'],
  search: async (request, signal) => {
    if (request.scope === 'actions') return { items: [] };

    const allWorkspaces = collectSearchWorkspaces(request.workspaces, request.assistantWorkspaces);

    if (!request.query) {
      if (request.scope !== 'all' && request.scope !== 'sessions') {
        return { items: [] };
      }
      const limit = request.scope === 'sessions'
        ? request.limitPerGroup
        : Math.min(request.limitPerGroup, DEFAULT_RECENT_SESSION_LIMIT);
      return {
        items: buildRecentMemorySessionItems(allWorkspaces, limit, request.locale, request.tCommon),
      };
    }

    const inMemoryItems = searchInMemorySessions(
      request.query,
      request.scope,
      allWorkspaces,
      request.locale,
      request.tCommon,
    );

    const results = await Promise.allSettled(allWorkspaces.map(async (workspace) => ({
      workspace,
      response: await sessionAPI.searchSessionContent({
        workspaceId: workspace.id,
        workspacePath: workspace.rootPath,
        remoteConnectionId: workspace.connectionId,
        remoteSshHost: workspace.sshHost,
        query: request.query,
        limit: request.limitPerGroup,
      }, signal),
    })));
    if (signal.aborted) throw new DOMException('Search aborted', 'AbortError');

    const persistedItems: GlobalSearchItem[] = [];
    const diagnostics: GlobalSearchProviderDiagnostic[] = [];
    let truncated = false;

    results.forEach((result, index) => {
      const workspace = allWorkspaces[index];
      const workspaceLabel = workspace ? getWorkspaceDisplayName(workspace) : 'Workspace';
      if (result.status === 'rejected') {
        diagnostics.push({
          providerId: 'session-content',
          code: 'workspace_unavailable',
          workspaceName: workspaceLabel,
          workspacePath: workspace?.rootPath,
          hostLabel: workspace?.sshHost,
          message: `${workspaceLabel}: ${
            result.reason instanceof Error ? result.reason.message : String(result.reason)
          }`,
        });
        return;
      }
      truncated ||= result.value.response.truncated;
      persistedItems.push(...result.value.response.hits.filter(hit =>
        request.scope !== 'sessions' || hit.kind === 'session'
      ).map((hit) =>
        sessionHitItem(result.value.workspace, hit, request.locale, request.tCommon)
      ));
      diagnostics.push(...(result.value.response.diagnostics ?? []).map((diagnostic) => ({
        providerId: 'session-content',
        code: diagnostic.code,
        workspaceName: workspaceLabel,
        workspacePath: workspace?.rootPath,
        hostLabel: workspace?.sshHost,
        message: diagnostic.message,
      })));
    });

    // Merge persisted + in-memory hits without duplicating the same session title hit.
    const mergedById = new Map<string, GlobalSearchItem>();
    for (const item of [...persistedItems, ...inMemoryItems]) {
      const existing = mergedById.get(item.id);
      if (!existing || item.score > existing.score) {
        mergedById.set(item.id, item);
      }
    }

    return { items: Array.from(mergedById.values()), diagnostics, truncated };
  },
};
