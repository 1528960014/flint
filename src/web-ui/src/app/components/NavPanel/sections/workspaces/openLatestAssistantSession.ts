import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { openMainSession } from '@/flow_chat/services/sessionActivation';
import { beginMainSessionActivationIntent } from '@/flow_chat/services/mainSessionActivationIntent';
import {
  dispatchHistorySessionOpenIntent,
  shouldShowHistorySessionOpenIntent,
} from '@/flow_chat/services/sessionOpenIntent';
import { sessionNavStatusService } from '@/flow_chat/services/sessionNavStatusService';
import { resolveSessionTitle } from '@/flow_chat/utils/sessionTitle';
import { i18nService } from '@/infrastructure/i18n';
import { sessionBelongsToWorkspaceNavRow } from '@/flow_chat/utils/sessionOrdering';
import { isBlankLiveSession, isInternalNavigationSession } from '../../sessionCatalogVisibility';
import { resolveSessionRelationship } from '@/flow_chat/utils/sessionMetadata';
import { flowChatSessionConfigForWorkspace } from '@/app/utils/projectSessionWorkspace';
import type { Session } from '@/flow_chat/types/flow-chat';
import type { WorkspaceInfo } from '@/shared/types';
import * as assistantSessionPreferences from './assistantSessionPreferences';
import { recordFlowChatDiagnostic, startFlowChatDiagnosticSpan } from '@/flow_chat/services/flowChatDiagnosticsBridge';

/** Hard cap on sequential metadata pages while searching for an assistant entry session. */
const MAX_ASSISTANT_LATEST_SCAN_PAGES = 12;

function isAssistantMainSession(session: Session, workspaceId: string): boolean {
  return (
    sessionBelongsToWorkspaceNavRow(session, workspaceId)
    && !isInternalNavigationSession(session)
    && session.persistedStatus !== 'archived'
    && !resolveSessionRelationship(session).parentSessionId
  );
}

// A reserved default may intentionally name a blank session. Automatic entry,
// on the other hand, can resume a local draft but not an untouched create-event shell.
function isLatestCandidate(session: Session, workspaceId: string): boolean {
  return isAssistantMainSession(session, workspaceId) && (!!session.draft || !isBlankLiveSession(session));
}

function findLatestInMemoryAssistantSession(workspaceId: string): Session | undefined {
  return Array.from(flowChatStore.getState().sessions.values())
    .filter(session => isLatestCandidate(session, workspaceId))
    .sort((a, b) => (
      Math.max(b.lastActiveAt ?? b.createdAt, 0) - Math.max(a.lastActiveAt ?? a.createdAt, 0)
      || b.createdAt - a.createdAt
    ))[0];
}

function triggerOpenIntentIfHistorical(session: Session | undefined): void {
  if (!session || !Array.isArray(session.dialogTurns)) return;
  const activeSessionId = flowChatStore.getState().activeSessionId;
  if (session.sessionId === activeSessionId) return;
  const isRunning = sessionNavStatusService?.isRunning?.(session.sessionId) ?? false;
  if (!shouldShowHistorySessionOpenIntent(session, { isRunning })) return;
  const title = resolveSessionTitle(session, (key, options) => i18nService.t(key, options));
  dispatchHistorySessionOpenIntent(session.sessionId, title);
  flowChatManager.preloadHistoricalSessionForOpen?.(session.sessionId);
}

const ASSISTANT_HOVER_PREWARM_MS = 100;
let assistantHoverPrewarmTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Speculatively warm assistant default preference and latest historical session
 * while the pointer rests on an assistant row so clicking opens immediately.
 */
export function prewarmAssistantLatestSession(workspace: WorkspaceInfo): void {
  if (assistantHoverPrewarmTimer !== null) {
    clearTimeout(assistantHoverPrewarmTimer);
  }
  assistantHoverPrewarmTimer = setTimeout(() => {
    assistantHoverPrewarmTimer = null;
    if ('prefetchAssistantDefaultSession' in assistantSessionPreferences) {
      assistantSessionPreferences.prefetchAssistantDefaultSession();
    }
    const cachedPref = 'peekAssistantDefaultSession' in assistantSessionPreferences
      ? assistantSessionPreferences.peekAssistantDefaultSession(workspace.id)
      : null;
    const targetSession = cachedPref?.sessionId
      ? flowChatStore.getState().sessions.get(cachedPref.sessionId)
      : findLatestInMemoryAssistantSession(workspace.id);
    if (
      targetSession && isAssistantMainSession(targetSession, workspace.id)
      && targetSession.sessionId !== flowChatStore.getState().activeSessionId
    ) {
      flowChatManager.prewarmHistoricalSession?.(targetSession.sessionId);
    }
  }, ASSISTANT_HOVER_PREWARM_MS);
}

export function cancelAssistantHoverPrewarm(): void {
  if (assistantHoverPrewarmTimer !== null) {
    clearTimeout(assistantHoverPrewarmTimer);
    assistantHoverPrewarmTimer = null;
  }
}

export interface OpenLatestAssistantSessionOptions {
  /** Open as a transient browse tab that auto-archives when switching away if untouched. */
  ephemeral?: boolean;
}

/** Read the owning host before choosing a session, including after a cold start. */
export async function openLatestAssistantSession(
  workspace: WorkspaceInfo,
  activateWorkspace: (workspaceId: string) => void | Promise<unknown>,
  onDefaultUnavailable?: () => void,
  isStillCurrent?: () => boolean,
  options?: OpenLatestAssistantSessionOptions,
): Promise<void> {
  const scope = getActiveSurfaceScope();
  const isCurrent = () => scope.isCurrent() && (isStillCurrent?.() ?? true);
  const isMainSession = (session: Session) => isAssistantMainSession(session, workspace.id);
  const ephemeral = Boolean(options?.ephemeral);
  const releaseActivationIntent = beginMainSessionActivationIntent(scope.surfaceId, { ephemeral });
  const openSpan = startFlowChatDiagnosticSpan('assistant_open_latest', {
    workspaceId: workspace.id,
    ephemeral,
  });

  try {
    // Use warm per-surface preference cache when available to eliminate a blocking
    // config IPC round-trip on every assistant click, and refresh in background.
    const cachedPreference = 'peekAssistantDefaultSession' in assistantSessionPreferences
      ? assistantSessionPreferences.peekAssistantDefaultSession(workspace.id)
      : null;
    let preference: { supported: boolean; sessionId: string | null };
    if (cachedPreference !== null) {
      preference = cachedPreference;
      if ('prefetchAssistantDefaultSession' in assistantSessionPreferences) {
        assistantSessionPreferences.prefetchAssistantDefaultSession();
      }
    } else {
      preference = await assistantSessionPreferences.readAssistantDefaultSession(workspace.id);
      scope.assertCurrent('read assistant entry session');
    }
    if (!isCurrent()) return;

    if (preference.sessionId) {
      const existingPreferred = flowChatStore.getState().sessions.get(preference.sessionId);
      const loaded = existingPreferred && isMainSession(existingPreferred)
        ? true
        : await flowChatStore.ensurePersistedSessionMetadata(preference.sessionId, workspace.id);
      scope.assertCurrent('load assistant default session');
      if (!isCurrent()) return;
      const preferred = flowChatStore.getState().sessions.get(preference.sessionId);
      if (loaded && preferred && isMainSession(preferred)) {
        flowChatStore.clearSessionUnreadCompletion(preferred.sessionId);
        triggerOpenIntentIfHistorical(preferred);
        await openMainSession(preferred.sessionId, {
          workspaceId: workspace.id,
          activateWorkspace,
          isCurrent,
          ...(ephemeral ? { ephemeral: true } : {}),
        });
        openSpan.finish('end', {
          sessionId: preferred.sessionId,
          source: 'default_preference',
          scannedPages: 0,
        });
        return;
      }
      // Preserve the pointer; unavailable history is not permission to erase a preference.
      onDefaultUnavailable?.();
    }
    const persistedActivity = new Map<string, number>();
    let cursor: string | undefined;
    let scannedPages = 0;
    const visitedCursors = new Set<string>();
    do {
      if (cursor) {
        if (visitedCursors.has(cursor) || scannedPages >= MAX_ASSISTANT_LATEST_SCAN_PAGES) {
          recordFlowChatDiagnostic('assistant_open_latest_scan_capped', {
            workspaceId: workspace.id,
            scannedPages,
            reason: visitedCursors.has(cursor) ? 'repeated_cursor' : 'page_budget_exhausted',
          }, { forceWarn: true });
          break;
        }
        visitedCursors.add(cursor);
      }
      scannedPages += 1;
      const page = await flowChatStore.loadSessionMetadataPage(
        workspace.id, 1, cursor, 'assistant_nav_latest',
      );
      scope.assertCurrent('openLatestAssistantSession');
      if (!isCurrent()) {
        openSpan.finish('cancelled', { scannedPages });
        return;
      }
      for (const metadata of page.sessions) {
        persistedActivity.set(metadata.sessionId, metadata.lastActiveAt);
      }
      // A page includes children; an orphaned child must not become the entry session.
      if (page.sessions.some(metadata => {
        const session = flowChatStore.getState().sessions.get(metadata.sessionId);
        return session && isLatestCandidate(session, workspace.id);
      })) break;
      cursor = page.hasMore ? page.nextCursor : undefined;
    } while (cursor);
    const activity = (session: Session) => Math.max(
      session.lastActiveAt ?? session.createdAt,
      persistedActivity.get(session.sessionId) ?? 0,
    );
    const latest = Array.from(flowChatStore.getState().sessions.values())
      .filter(session => isLatestCandidate(session, workspace.id))
      .sort((a, b) => activity(b) - activity(a) || b.createdAt - a.createdAt)[0];
    const sessionId = latest?.sessionId ?? await flowChatManager.createChatDraft(
      flowChatSessionConfigForWorkspace(workspace), 'Claw',
    );
    scope.assertCurrent('openLatestAssistantSession');
    if (!isCurrent()) return;
    flowChatStore.clearSessionUnreadCompletion(sessionId);
    triggerOpenIntentIfHistorical(flowChatStore.getState().sessions.get(sessionId));
    await openMainSession(sessionId, {
      workspaceId: workspace.id,
      activateWorkspace,
      isCurrent,
      ...(ephemeral ? { ephemeral: true } : {}),
    });
    openSpan.finish('end', {
      sessionId,
      source: latest ? 'latest_session' : 'new_draft',
      scannedPages,
    });
  } finally {
    releaseActivationIntent();
  }
}
