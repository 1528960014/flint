import { appManager } from '@/app/services/AppManager';
import { useSceneStore } from '@/app/stores/sceneStore';
import { flowChatStore } from '../store/FlowChatStore';
import { flowChatManager } from './FlowChatManager';
import { syncSessionToModernStore } from './storeSync';
import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { resolveSessionSceneWorkspace } from '@/app/services/sessionSceneTarget';
import { sessionProjectWorkspacePath } from '../utils/sessionWorkspace';
import { i18nService } from '@/infrastructure/i18n';
import { beginMainSessionActivationIntent } from './mainSessionActivationIntent';
import { startFlowChatDiagnosticSpan } from './flowChatDiagnosticsBridge';

interface SessionActivationOptions {
  workspaceId?: string;
  activateWorkspace?: (workspaceId: string) => void | Promise<unknown>;
  isCurrent?: () => boolean;
  /** Open as a transient browse tab that auto-archives when switching away if untouched. */
  ephemeral?: boolean;
}

let activationRequest = 0;
let workspaceActivation: Promise<unknown> = Promise.resolve();
let pendingWorkspaceActivations = 0;

export async function openMainSession(
  sessionId: string,
  options?: SessionActivationOptions,
): Promise<void> {
  const releaseIntent = beginMainSessionActivationIntent(getActiveSurfaceScope().surfaceId, {
    sessionId,
    ephemeral: Boolean(options?.ephemeral),
  });
  try {
    const activated = await activateMainSession(sessionId, options);
    if (!activated) return;
    appManager.updateLayout({
      leftPanelActiveTab: 'sessions',
      leftPanelCollapsed: false,
    });

    if (options?.ephemeral) {
      useSceneStore.getState().openScene('session', { ephemeral: true });
    } else {
      useSceneStore.getState().openScene('session');
    }
  } finally {
    releaseIntent();
  }
}

export async function activateMainSession(sessionId: string, options?: SessionActivationOptions): Promise<boolean> {
  const scope = getActiveSurfaceScope();
  const request = ++activationRequest;
  const isCurrent = () => scope.isCurrent() && request === activationRequest && (options?.isCurrent?.() ?? true);
  if (!isCurrent()) return false;
  const releaseIntent = beginMainSessionActivationIntent(scope.surfaceId, {
    sessionId,
    ephemeral: Boolean(options?.ephemeral),
  });
  const activationSpan = startFlowChatDiagnosticSpan('session_activate', {
    sessionId,
    workspaceId: options?.workspaceId ?? null,
    ephemeral: Boolean(options?.ephemeral),
  });
  let activationOutcome = 'cancelled';
  try {
    // A session first seen on a background device is promoted (model window,
    // state machine) before anything opens it, whichever entry point is used.
    if (flowChatStore.hasUnpromotedSeed(sessionId)) {
      await flowChatStore.promoteSeededSessions(sessionId);
      if (!isCurrent()) return false;
    }
    const session = flowChatStore.getState().sessions.get(sessionId);
    const workspace = session && resolveSessionSceneWorkspace(session, workspaceManager.getState().openedWorkspaces.values());
    const workspaceId = options?.workspaceId ?? workspace?.id;
    if (session && sessionProjectWorkspacePath(session) && !workspaceId
      && workspaceManager.getState().currentWorkspace) {
      throw new Error(i18nService.t('common:sceneBar.workspaceUnavailable'));
    }
    if (workspaceId && workspaceManager.getState().activeWorkspaceId !== workspaceId) {
      // Read the session's history while its workspace is being activated
      // instead of after: the read addresses the session's own workspace, and
      // the switch below adopts the read already in flight.
      flowChatManager.prewarmHistoricalSession(sessionId);
    }
    if (workspaceId && (pendingWorkspaceActivations > 0 || workspaceManager.getState().activeWorkspaceId !== workspaceId)) {
      pendingWorkspaceActivations++;
      // Workspace activation mutates the host as well as the frontend. Serialize
      // it so a slow A request cannot finish after a newer B request on the host.
      const activation = workspaceActivation.then(async () => {
        if (!isCurrent() || workspaceManager.getState().activeWorkspaceId === workspaceId) return;
        await (options?.activateWorkspace ?? (id => workspaceManager.setActiveWorkspace(id)))(workspaceId);
      });
      workspaceActivation = activation.catch(() => undefined);
      try {
        await activation;
      } finally {
        pendingWorkspaceActivations--;
      }
      if (!isCurrent()) return false;
    }
    const isTargetActive = () => {
      const state = flowChatStore.getState();
      return isCurrent() && state.activeSessionId === sessionId && state.sessions.has(sessionId);
    };
    const targetSession = flowChatStore.getState().sessions.get(sessionId) ?? null;
    if (!targetSession) {
      return false;
    }

    if (isTargetActive()) {
      const activeSession = flowChatStore.getState().sessions.get(sessionId) ?? null;
      if (
        activeSession?.externalHistory?.mode === 'follow' || (activeSession?.isHistorical &&
        (activeSession.historyState === 'metadata-only' || activeSession.historyState === 'failed'))
      ) {
        await flowChatManager.switchChatSession(sessionId, isCurrent);
        if (!isTargetActive()) {
          return false;
        }
      }
      syncSessionToModernStore(sessionId);
    } else {
      await flowChatManager.switchChatSession(sessionId, isCurrent);
      if (!isTargetActive()) {
        return false;
      }
      syncSessionToModernStore(sessionId);
    }
    activationOutcome = 'activated';
    return true;
  } catch (error) {
    activationOutcome = 'failed';
    throw error;
  } finally {
    const sessionSnapshot = flowChatStore.getState().sessions.get(sessionId);
    activationSpan.finish(activationOutcome, {
      turnCount: sessionSnapshot?.dialogTurns?.length ?? 0,
      historyState: sessionSnapshot?.historyState ?? 'missing',
    });
    releaseIntent();
  }
}
