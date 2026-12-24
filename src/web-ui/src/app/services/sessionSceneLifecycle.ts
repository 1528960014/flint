import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { activateMainSession } from '@/flow_chat/services/sessionActivation';
import {
  dispatchHistorySessionOpenIntent,
  shouldShowHistorySessionOpenIntent,
} from '@/flow_chat/services/sessionOpenIntent';
import { startAutoSync } from '@/flow_chat/services/storeSync';
import { sessionNavStatusService } from '@/flow_chat/services/sessionNavStatusService';
import { isEphemeralMainSessionActivation, onSessionTabPromotion } from '@/flow_chat/services/mainSessionActivationIntent';
import { useActiveInspectorSubagentSessionId } from '@/flow_chat/hooks/useActiveInspectorSubagentSessionId';
import { selectActiveBtwSessionTab, type BtwSessionPanelData } from '@/flow_chat/services/btwSessionPane';
import { useAgentCanvasStore } from '../components/panels/content-canvas/stores';
import { resolveSessionTitle } from '@/flow_chat/utils/sessionTitle';
import { i18nService } from '@/infrastructure/i18n';
import { workspaceManager, type WorkspaceEvent } from '@/infrastructure/services/business/workspaceManager';
import { getActiveSurfaceId, isSurfaceChangedError } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { createLogger } from '@/shared/utils/logger';
import { recordFlowChatDiagnostic } from '@/flow_chat/services/flowChatDiagnosticsBridge';
import { useDeviceOpenIntent } from '@/infrastructure/peer-device/deviceOpenIntent';
import {
  isRestoredPinnedTabAwaitingHydration,
  markRestoredPinnedTabHydrated,
  registerPinnedTabTitleResolver,
  registerSessionSceneNavigation,
  syncPersistedPinnedSceneTabs,
  useSceneStore,
} from '../stores/sceneStore';
import { getSessionSceneTabId, isSessionSceneId, sessionSceneWorkspaceId, type SceneTabId, type SessionSceneTarget } from '../components/SceneBar/types';
import { startSessionPaneLayoutSync } from '../scenes/session/sessionPaneLayoutSync';
import { resolveSessionSceneTarget, resolveSessionSceneWorkspace } from './sessionSceneTarget';
import { selectedSessionTab, tabPane } from '../workbench/scenePaneModel';

const log = createLogger('SessionSceneLifecycle');
const BUSY_SESSION_STATUS_KINDS = new Set(['running', 'queued', 'approval', 'input']);

/**
 * Tabs own one resource reference per workspace; FlowChat owns all sessions.
 * The shell coordinates navigation with the one active-session presentation.
 */
export function startSessionSceneLifecycle(): () => void {
  const stopPromotion = onSessionTabPromotion(id => useSceneStore.getState().promoteSessionTab(id));
  const syncInspector = () => {
    const tab = selectActiveBtwSessionTab(useAgentCanvasStore.getState());
    const data = tab?.content.data as BtwSessionPanelData | undefined;
    useActiveInspectorSubagentSessionId.setState(data?.childSessionId ?? null, true);
  };
  const stopInspector = useAgentCanvasStore.subscribe(syncInspector);
  syncInspector();
  const stopProjectionSync = startAutoSync();
  const stopPaneLayoutSync = startSessionPaneLayoutSync();
  const stopPinnedTitleResolver = registerPinnedTabTitleResolver(tab => {
    if (!tab.session) return tab.titleSnapshot;
    const sessions = tab.session.surfaceId === getActiveSurfaceId()
      ? flowChatStore.getState().sessions
      : flowChatStore.getSurfaceSessions(tab.session.surfaceId);
    const title = sessions.get(tab.session.sessionId)?.title?.trim();
    return title || tab.titleSnapshot;
  });
  const current = () => {
    const session = flowChatStore.getActiveSession();
    return session ? resolveSessionSceneTarget(
      session, workspaceManager.getState().openedWorkspaces.values(), getActiveSurfaceId(),
    ) : null;
  };
  const stopNavigation = registerSessionSceneNavigation({
    current,
    isActive: target => {
      if (target.surfaceId !== getActiveSurfaceId() || current()?.sessionId !== target.sessionId) return false;
      const session = flowChatStore.getActiveSession()!;
      const state = workspaceManager.getState();
      // A session is active when the workspace it is listed under is active, and
      // that is the same owning row its tab key and the navigation list use. A
      // worktree session therefore counts as active in its project; comparing its
      // execution worktree instead would leave the scene permanently inactive and
      // re-activate it on every change, which cancels the selection the user made.
      const workspace = resolveSessionSceneWorkspace(session, state.openedWorkspaces.values());
      return workspace ? workspace.id === state.activeWorkspaceId : !state.currentWorkspace;
    },
    isBusy: target => {
      const snapshot = sessionNavStatusService.getSnapshot(target.sessionId);
      return (
        BUSY_SESSION_STATUS_KINDS.has(snapshot.kind)
        || sessionNavStatusService.isSurfaceRunning(target.surfaceId, target.sessionId)
        || sessionNavStatusService.isRunning(target.sessionId)
      );
    },
    getTitle: target => {
      const sessions = target.surfaceId === getActiveSurfaceId()
        ? flowChatStore.getState().sessions
        : flowChatStore.getSurfaceSessions(target.surfaceId);
      const session = sessions.get(target.sessionId);
      if (!session) return undefined;
      return resolveSessionTitle(session, (key, options) => i18nService.t(key, { ns: 'flow-chat', ...options }));
    },
    activate: async (target, isCurrent) => {
      if (!isCurrent()) return false;
      if (target.surfaceId !== getActiveSurfaceId()) {
        // Another device's tab: render that device and open the session there,
        // the same open as its sidebar row. The open holds and selects the tab.
        const { openAgentCompanionSession } = await import('./openAgentCompanionSession');
        void openAgentCompanionSession(target.sessionId, target.surfaceId, sessionSceneWorkspaceId(target))
          .catch(error => log.warn('Failed to open another device session tab', { surfaceId: target.surfaceId, error }));
        return false;
      }
      try {
        if (!flowChatStore.getState().sessions.has(target.sessionId)) {
          const wsId = sessionSceneWorkspaceId(target);
          if (wsId) {
            // Load only the single target session metadata instead of pulling the
            // entire workspace catalog (`list_persisted_sessions`) into memory.
            // On workspaces with 1,000+ historical sessions, full-catalog hydration
            // stalls tab activation and bloats FlowChatStore state unnecessarily.
            let ensured = false;
            if (typeof flowChatStore.ensurePersistedSessionMetadata === 'function') {
              ensured = await flowChatStore.ensurePersistedSessionMetadata(target.sessionId, wsId).catch(error => {
                log.warn('Failed to pre-load target session metadata for restored pinned tab', {
                  workspaceId: wsId,
                  sessionId: target.sessionId,
                  error,
                });
                return false;
              });
              if (!isCurrent()) return false;
            }
            if (!ensured && !flowChatStore.getState().sessions.has(target.sessionId)) {
              recordFlowChatDiagnostic('pinned_tab_metadata_fallback_full_scan', {
                workspaceId: wsId,
                sessionId: target.sessionId,
              });
              await flowChatStore.initializeFromDisk(wsId, 'pinned-tab-activate').catch(error => {
                log.warn('Failed to pre-load workspace sessions for restored pinned tab', {
                  workspaceId: wsId,
                  sessionId: target.sessionId,
                  error,
                });
              });
              if (!isCurrent()) return false;
            }
          }
        }
        const targetSession = flowChatStore.getState().sessions.get(target.sessionId);
        if (
          targetSession
          && targetSession.sessionId !== flowChatStore.getState().activeSessionId
          && shouldShowHistorySessionOpenIntent(targetSession, {
            isRunning: sessionNavStatusService.isRunning(targetSession.sessionId),
          })
        ) {
          const title = resolveSessionTitle(targetSession, (key, options) => i18nService.t(key, { ns: 'flow-chat', ...options }));
          dispatchHistorySessionOpenIntent(targetSession.sessionId, title);
          flowChatManager.preloadHistoricalSessionForOpen?.(targetSession.sessionId);
        }
        return await activateMainSession(target.sessionId, { isCurrent });
      } catch (error) {
        if (isCurrent() && !isSurfaceChangedError(error)) {
          log.error('Failed to activate session tab', { sessionId: target.sessionId, error });
          if (!isDesktopRuntime()) {
            if (flowChatStore.getState().sessions.has(target.sessionId)) {
              flowChatStore.switchSession(target.sessionId);
              return true;
            }
            return false;
          }
          const [{ notificationService }, { peerReplyLostMessage }, { i18nService }] = await Promise.all([
            import('@/shared/notification-system'),
            import('@/infrastructure/peer-device/peerReplyLost'),
            import('@/infrastructure/i18n'),
          ]);
          const message = peerReplyLostMessage(error, (key, options) => i18nService.t(key, options))
            ?? (error instanceof Error ? error.message : String(error));
          if (isCurrent()) notificationService.error(message);
        }
        return false;
      }
    },
  });

  let previousSelection = current();
  let previousSurface = getActiveSurfaceId();
  let previousWorkspaces = new Map(workspaceManager.getState().openedWorkspaces);
  let reconciling = false;
  const reconcile = (event?: WorkspaceEvent) => {
    if (reconciling) return;
    reconciling = true;
    try {
      const surfaceId = getActiveSurfaceId();
      if (surfaceId !== previousSurface) {
        previousSurface = surfaceId;
        previousSelection = current();
        previousWorkspaces = new Map(workspaceManager.getState().openedWorkspaces);
        useSceneStore.getState().resetForPeerSwitch(true);
        // The device's own active session comes back to its kept tab.
        const scenes = useSceneStore.getState();
        if (previousSelection && !scenes.activeTabId?.startsWith('session:') && !scenes.pendingTabId
          && scenes.openTabs.some(tab => tab.id === getSessionSceneTabId(previousSelection!))) {
          scenes.openSessionScene(previousSelection);
        }
      }
      const closedWorkspace = event?.type === 'workspace:closed' || event?.type === 'workspace:removed'
        ? previousWorkspaces.get(event.workspaceId) : undefined;
      if (event) previousWorkspaces = new Map(workspaceManager.getState().openedWorkspaces);
      const selected = current();
      // Identity enrichment (or a closed workspace falling back to a path) is
      // reconciled below. It is not a request to activate the session again.
      const selectionChanged = selected?.sessionId !== previousSelection?.sessionId;
      previousSelection = selected;
      const scenes = useSceneStore.getState();
      // The pending navigation owns the upcoming selection. Bootstrap/hydrate
      // notifications cannot replace its destination or steal its focus.
      if (selectionChanged && selected && !scenes.pendingTabId) {
        const presentation = selectedSessionTab(scenes);
        if (presentation || isSessionSceneId(scenes.activeTabId)) {
          const ephemeral = isEphemeralMainSessionActivation(surfaceId, selected.sessionId);
          scenes.openSessionScene(selected, {
            focus: !presentation || scenes.focusedPane === tabPane(presentation),
            ...(ephemeral ? { ephemeral: true } : {}),
          });
        } else {
          scenes.updateSessionScene(selected);
        }
      }
      const source = flowChatStore.getState();
      const targets = new Map<string, SessionSceneTarget>();
      const keepUnloadedIds = new Set<SceneTabId>();
      for (const tab of useSceneStore.getState().openTabs) {
        if (!tab.session || tab.session.surfaceId !== surfaceId) continue;
        let foundInSource = false;
        for (const sessionId of new Set([tab.session.sessionId, ...tab.sessionHistory ?? []])) {
          const session = source.sessions.get(sessionId);
          // Retire only explicitly closed workspace tabs. Cached sessions remain
          // recoverable, and an offline remote workspace is not a close event.
          if (session && closedWorkspace && resolveSessionSceneWorkspace(session, [closedWorkspace])) continue;
          if (session) {
            foundInSource = true;
            targets.set(sessionId, scenes.pendingTabId
              // Keep the transaction's identity until it commits. Metadata may
              // acquire a workspace id while activation is awaiting the host.
              ? { ...tab.session, sessionId }
              : resolveSessionSceneTarget(
                session, workspaceManager.getState().openedWorkspaces.values(), surfaceId,
              ));
          }
        }
        if (!foundInSource && isRestoredPinnedTabAwaitingHydration(tab.id)) {
          const wsId = sessionSceneWorkspaceId(tab.session);
          const explicitlyClosed = Boolean(closedWorkspace && wsId && closedWorkspace.id === wsId);
          const workspaceLoaded = Boolean(wsId && flowChatStore.hasLoadedWorkspaceMetadata(wsId));
          if (!explicitlyClosed && !workspaceLoaded) {
            keepUnloadedIds.add(tab.id);
          } else {
            markRestoredPinnedTabHydrated(tab.id);
          }
        }
      }
      useSceneStore.getState().reconcileSessionScenes(targets, { keepUnloadedIds });
      syncPersistedPinnedSceneTabs();
    } finally {
      reconciling = false;
    }
  };

  // Streaming token/tool updates mutate FlowChatState at up to 60Hz without
  // changing session topology or tab metadata. Select a compact metadata
  // signature so streaming chunks never trigger full scene reconciliation or
  // pinned-tab serialization.
  const selectLifecycleSignature = (state: ReturnType<typeof flowChatStore.getState>): string => {
    const surfaceId = getActiveSurfaceId();
    const parts: string[] = [surfaceId, state.activeSessionId ?? '', String(state.sessions.size)];
    const pushSessionMeta = (sessionId: string) => {
      const session = state.sessions.get(sessionId);
      if (!session) {
        parts.push(`${sessionId}:missing`);
        return;
      }
      parts.push(
        `${sessionId}:${session.title ?? ''}:${session.titleSource ?? ''}:${session.workspaceId ?? ''}:${session.workspacePath ?? ''}:${session.projectWorkspaceId ?? ''}:${session.projectWorkspacePath ?? ''}:${session.config?.workspaceId ?? ''}:${session.config?.workspacePath ?? ''}:${session.remoteConnectionId ?? ''}:${session.parentSessionId ?? ''}`,
      );
    };
    if (state.activeSessionId) {
      pushSessionMeta(state.activeSessionId);
    }
    const seen = new Set<string>();
    if (state.activeSessionId) seen.add(state.activeSessionId);
    for (const tab of useSceneStore.getState().openTabs) {
      if (!tab.session || tab.session.surfaceId !== surfaceId) continue;
      if (!seen.has(tab.session.sessionId)) {
        seen.add(tab.session.sessionId);
        pushSessionMeta(tab.session.sessionId);
      }
      if (tab.sessionHistory) {
        for (const id of tab.sessionHistory) {
          if (!seen.has(id)) {
            seen.add(id);
            pushSessionMeta(id);
          }
        }
      }
    }
    return parts.join('|');
  };

  const unsubscribeSessions = flowChatStore.subscribeSelector(
    selectLifecycleSignature,
    () => reconcile(),
  );
  const unsubscribeScenes = useSceneStore.subscribe(() => reconcile());
  const unsubscribeWorkspaces = workspaceManager.addEventListener(reconcile);
  // A held cross-device tab is released (or adopted) when its open settles.
  const unsubscribeDeviceOpen = useDeviceOpenIntent.subscribe((state, previous) => {
    if (previous.intent && !state.intent) reconcile();
  });
  reconcile();

  return () => {
    unsubscribeDeviceOpen();
    unsubscribeSessions();
    unsubscribeScenes();
    unsubscribeWorkspaces();
    stopPromotion();
    stopInspector();
    useActiveInspectorSubagentSessionId.setState(null, true);
    stopNavigation();
    stopPinnedTitleResolver();
    stopPaneLayoutSync();
    stopProjectionSync();
  };
}
