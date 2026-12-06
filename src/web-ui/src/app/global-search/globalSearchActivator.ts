import { appManager } from '@/app/services/AppManager';
import { useSettingsStore } from '@/app/scenes/settings/settingsStore';
import { expandSessionAuxPane } from '@/app/scenes/session/sessionPanelLayout';
import { isSessionSceneId } from '@/app/components/SceneBar/types';
import { isGlobalOverlaySceneId } from '@/app/scenes/registry';
import { openLatestAssistantSession } from '@/app/components/NavPanel/sections/workspaces/openLatestAssistantSession';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { openMainSession } from '@/flow_chat/services/sessionActivation';
import { openBtwSessionInAuxPane } from '@/flow_chat/services/btwSessionPane';
import {
  dispatchHistorySessionOpenIntent,
  shouldShowHistorySessionOpenIntent,
} from '@/flow_chat/services/sessionOpenIntent';
import { resolveSessionRelationship } from '@/flow_chat/utils/sessionMetadata';
import {
  FLOWCHAT_FOCUS_ITEM_EVENT,
  type FlowChatFocusItemRequest,
} from '@/flow_chat/events/flowchatNavigation';
import { globalEventBus } from '@/infrastructure/event-bus';
import { appearanceService } from '@/infrastructure/appearance';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import { openFileInBestTarget } from '@/shared/utils/tabUtils';
import { WorkspaceKind, type WorkspaceInfo } from '@/shared/types';
import { useSceneStore } from '@/app/stores/sceneStore';
import { activateProductAction } from './productActionActivator';
import { getMiniAppSceneId } from '@/app/scenes/sparks/miniAppActivity';
import { dispatchSparkCommand, openSparkInTile } from '@/app/scenes/sparks/sparkSurfaceLauncher';
import { useSparkSurfaceStore } from '@/app/scenes/sparks/sparkSurfaceStore';
import { activateInteractiveCapability } from './interactiveCapabilityActivator';
import type { GlobalSearchTarget } from './types';

export interface GlobalSearchActivationContext {
  setActiveWorkspace: (workspaceId: string) => Promise<unknown>;
  selectAssistantWorkspace: (workspaceId: string) => void;
  openAssistant: (workspaceId: string) => void;
  tCommon: (key: string, options?: Record<string, unknown>) => string;
}

const FOCUS_VIEWPORT_READY_TIMEOUT_MS = 2000;

function afterNextPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });
}

function findKnownWorkspace(workspaceId: string): WorkspaceInfo | undefined {
  const catalog = workspaceManager.getState();
  return catalog.openedWorkspaces.get(workspaceId)
    ?? catalog.assistantWorkspaces?.find(workspace => workspace.id === workspaceId)
    ?? catalog.recentWorkspaces.find(workspace => workspace.id === workspaceId);
}

function hasMountedFlowChatViewport(sessionId: string): boolean {
  if (typeof document === 'undefined') return false;
  const nodes = document.querySelectorAll<HTMLElement>('[data-flowchat-selection-root]');
  for (const node of nodes) {
    if (node.dataset.flowchatSelectionRoot === sessionId && node.getClientRects().length > 0) {
      return true;
    }
  }
  return false;
}

async function waitForFlowChatViewportReady(sessionId: string): Promise<void> {
  await afterNextPaint();
  if (typeof document === 'undefined') return;
  const hasRealWorkbenchShell = Boolean(
    document.querySelector('[data-testid="scene-viewport"], [data-flowchat-selection-root]'),
  );
  if (!hasRealWorkbenchShell) return;

  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  while (now() - startedAt < FOCUS_VIEWPORT_READY_TIMEOUT_MS) {
    if (hasMountedFlowChatViewport(sessionId)) {
      return;
    }
    await afterNextPaint();
  }
}

function ensureWorkbenchVisibleForSession(): void {
  const scenes = useSceneStore.getState();
  if (isGlobalOverlaySceneId(scenes.activeTabId)) {
    scenes.returnToWorkbench();
  }
  const latestScenes = useSceneStore.getState();
  if (!isSessionSceneId(latestScenes.activeTabId)) {
    if (flowChatStore.getState().activeSessionId) {
      latestScenes.openScene('session');
    }
  }
}

export async function activateGlobalSearchTarget(
  target: GlobalSearchTarget,
  context: GlobalSearchActivationContext,
): Promise<void> {
  switch (target.kind) {
    case 'action':
      await activateProductAction(target.actionId, { t: context.tCommon });
      return;
    case 'workspace': {
      await context.setActiveWorkspace(target.workspaceId);
      const scenes = useSceneStore.getState();
      if (isGlobalOverlaySceneId(scenes.activeTabId)) {
        scenes.returnToWorkbench();
      }
      appManager.updateLayout({ leftPanelCollapsed: false });
      return;
    }
    case 'spark':
      if (target.commandAction) {
        dispatchSparkCommand(target.appId, target.commandAction, {
          surface: target.surface,
          title: target.title,
        });
      } else if (target.surface === 'tile') {
        openSparkInTile(target.appId, { title: target.title });
      } else if (target.surface === 'island' || target.surface === 'sidebar_widget') {
        useSparkSurfaceStore.getState().setKeepAlive(target.appId, true, 'command');
      } else {
        useSceneStore.getState().openScene(getMiniAppSceneId(target.appId));
      }
      return;
    case 'assistant': {
      context.selectAssistantWorkspace(target.workspaceId);
      const assistantWorkspace = findKnownWorkspace(target.workspaceId);
      if (assistantWorkspace) {
        await openLatestAssistantSession(assistantWorkspace, context.setActiveWorkspace);
        return;
      }
      context.openAssistant(target.workspaceId);
      await context.setActiveWorkspace(target.workspaceId);
      appManager.updateLayout({ leftPanelActiveTab: 'profile', leftPanelCollapsed: false });
      useSceneStore.getState().openScene('assistant');
      return;
    }
    case 'session': {
      const scope = getActiveSurfaceScope();
      const targetWorkspace = findKnownWorkspace(target.workspaceId);
      if (targetWorkspace?.workspaceKind === WorkspaceKind.Assistant) {
        context.selectAssistantWorkspace(target.workspaceId);
      }

      const existingInMemory = flowChatStore.getState().sessions.get(target.sessionId);
      const hasInMemorySession = Boolean(
        existingInMemory && existingInMemory.persistedStatus !== 'archived',
      );
      let available = hasInMemorySession;
      if (
        !available
        || (!existingInMemory?.workspaceId && !existingInMemory?.config.workspaceId)
        || (existingInMemory?.sessionKind === 'subagent' && existingInMemory.continuationPolicy === undefined)
      ) {
        available = await flowChatStore.ensurePersistedSessionMetadata(
          target.sessionId,
          target.workspaceId,
        );
      }
      if (!available && !flowChatStore.getState().sessions.has(target.sessionId)) {
        throw new Error(context.tCommon('nav.search.errors.sessionUnavailable'));
      }

      const session = flowChatStore.getState().sessions.get(target.sessionId);
      if (!session) {
        throw new Error(context.tCommon('nav.search.errors.sessionUnavailable'));
      }

      const resolvedWorkspaceId = target.workspaceId || session.workspaceId || session.config.workspaceId;
      const activateWorkspace = resolvedWorkspaceId
        ? (workspaceId: string) => context.setActiveWorkspace(workspaceId)
        : undefined;

      const relationship = resolveSessionRelationship(session);
      const parentSessionId = relationship.parentSessionId;
      const openInAuxPane = Boolean(relationship.canOpenInAuxPane && parentSessionId);

      if (openInAuxPane && parentSessionId) {
        if (!flowChatStore.getState().sessions.has(parentSessionId) && resolvedWorkspaceId) {
          await flowChatStore.ensurePersistedSessionMetadata(parentSessionId, resolvedWorkspaceId);
        }
        const parentSession = flowChatStore.getState().sessions.get(parentSessionId);
        if (parentSession) {
          if (shouldShowHistorySessionOpenIntent(parentSession)) {
            dispatchHistorySessionOpenIntent(parentSessionId, parentSession.title);
            flowChatManager.preloadHistoricalSessionForOpen?.(parentSessionId);
          }
          await openMainSession(parentSessionId, {
            workspaceId: resolvedWorkspaceId,
            activateWorkspace,
          });
          if (flowChatStore.getState().activeSessionId !== parentSessionId) {
            throw new Error(context.tCommon('nav.search.errors.sessionUnavailable'));
          }
          openBtwSessionInAuxPane({
            childSessionId: target.sessionId,
            parentSessionId,
            workspaceId: resolvedWorkspaceId,
            workspacePath: session.workspacePath || target.workspacePath,
            expand: true,
          });
          expandSessionAuxPane();
        } else {
          // Parent metadata is unavailable; fall back to opening the session directly.
          await openMainSession(target.sessionId, {
            workspaceId: resolvedWorkspaceId,
            activateWorkspace,
          });
          if (flowChatStore.getState().activeSessionId !== target.sessionId) {
            throw new Error(context.tCommon('nav.search.errors.sessionUnavailable'));
          }
        }
      } else {
        flowChatStore.clearSessionUnreadCompletion(target.sessionId);
        flowChatStore.clearSessionNeedsAttention(target.sessionId);
        if (shouldShowHistorySessionOpenIntent(session)) {
          dispatchHistorySessionOpenIntent(target.sessionId, session.title);
          flowChatManager.preloadHistoricalSessionForOpen?.(target.sessionId);
        }
        await openMainSession(target.sessionId, {
          workspaceId: resolvedWorkspaceId,
          activateWorkspace,
        });
        if (flowChatStore.getState().activeSessionId !== target.sessionId) {
          throw new Error(context.tCommon('nav.search.errors.sessionUnavailable'));
        }
      }

      const hasTurnTarget = Boolean(target.turnId) || target.turnIndex !== undefined;
      if (hasTurnTarget) {
        const normalizedTurnIndex = target.turnIndex !== undefined
          ? Math.max(1, Math.floor(target.turnIndex))
          : undefined;
        await waitForFlowChatViewportReady(target.sessionId);
        const request: FlowChatFocusItemRequest = {
          sessionId: target.sessionId,
          turnId: target.turnId,
          turnIndex: normalizedTurnIndex,
          embedded: openInAuxPane,
          surfaceEpoch: scope.epoch,
          source: 'global-search',
        };
        void globalEventBus.emit(FLOWCHAT_FOCUS_ITEM_EVENT, request, 'GlobalSearch');
      }
      return;
    }
    case 'file': {
      await context.setActiveWorkspace(target.workspaceId);
      openFileInBestTarget({
        filePath: target.filePath,
        fileName: target.fileName,
        workspaceId: target.workspaceId,
        workspacePath: target.workspacePath,
        jumpToLine: target.lineNumber,
      });
      return;
    }
    case 'settings':
      useSettingsStore.getState().openDestination(target.destination);
      useSceneStore.getState().openScene('settings');
      return;
    case 'capability':
      await activateInteractiveCapability(target.capabilityId, {
        t: context.tCommon,
        itemId: target.itemId,
      });
      return;
    case 'orchestration-item': {
      const { selectItem, items } = useOrchestrationStore.getState();
      if (!items.some(item => item.id === target.itemId)) {
        await useOrchestrationStore.getState().loadItems();
      }
      selectItem(target.itemId);
      // Leave global overlay pages (Settings / Super Agent / Skills / Sparks)
      // so the session scene and its right-hand inspector become visible.
      ensureWorkbenchVisibleForSession();
      expandSessionAuxPane();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('flint:inspector-select-tab', {
          detail: { tab: 'items', itemId: target.itemId },
        }));
      }
      return;
    }
    case 'theme':
      await appearanceService.select(target.themeId);
      return;
  }
}
