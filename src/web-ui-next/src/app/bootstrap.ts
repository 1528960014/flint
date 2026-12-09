import { createElement, lazy, Suspense, type ComponentType } from 'react';
import { daemonEventStream, daemonSdk, hasDesktopHostBridge } from '@/daemon-sdk';
import { chatStreamCoordinator } from '@/domains/chat-engine';
import { domainEventBus } from '@/domains/events/domainEventBus';
import { attachAppShellEventBridge, useAppShellStore } from '@/domains/stores/appShellStore';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import {
  attachSessionCatalogEventBridge,
  useSessionCatalogStore,
} from '@/domains/stores/sessionCatalogStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import {
  attachWorkbenchLayoutEventBridge,
  useWorkbenchLayoutStore,
} from '@/domains/stores/workbenchLayoutStore';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { registerPreviewRenderer, registerScene } from '@/shell';
import {
  BUILTIN_SKINS,
  FLINT_OBSIDIAN_SKIN,
  FLINT_PAPER_SKIN,
  projectSkinToDocument,
  readBootstrapAppearanceSnapshot,
  type AppearanceMode,
} from '@/tokens';

const LazyReadonlyFileDiffPane = lazy(() =>
  import('@/scenes/chat/ReadonlyFileDiffPane').then(mod => ({
    default: mod.ReadonlyFileDiffPane,
  })),
);

export interface BootstrapRuntimeHandle {
  initialMode: AppearanceMode;
  locale: string;
  hostAttached: boolean;
  dispose: () => void;
}

export function registerDefaultMvpScenes(): () => void {
  const toScene = <T,>(component: T) => ({
    default: component as unknown as ComponentType<Record<string, unknown>>,
  });

  registerScene<Record<string, unknown>>({
    id: 'chat',
    label: '对话',
    load: () => import('@/scenes/chat').then(mod => toScene(mod.ChatScene)),
  });
  registerScene<Record<string, unknown>>({
    id: 'editor',
    label: '编辑器',
    load: () => import('@/scenes/editor').then(mod => toScene(mod.EditorScene)),
  });
  registerScene<Record<string, unknown>>({
    id: 'git',
    label: 'Git',
    load: () => import('@/scenes/git').then(mod => toScene(mod.GitScene)),
  });
  registerScene<Record<string, unknown>>({
    id: 'terminal',
    label: '终端',
    load: () => import('@/scenes/terminal').then(mod => toScene(mod.TerminalScene)),
  });
  registerScene<Record<string, unknown>>({
    id: 'super-agent',
    label: 'Super Agent',
    load: () => import('@/scenes/super-agent').then(mod => toScene(mod.SuperAgentScene)),
  });
  registerScene<Record<string, unknown>>({
    id: 'sparks',
    label: 'Sparks',
    load: () => import('@/scenes/sparks').then(mod => toScene(mod.SparksScene)),
  });

  const renderPreviewPane = (
    slot: Parameters<Parameters<typeof registerPreviewRenderer>[1]>[0],
  ) => {
    const ref = slot.contentRef;
    if (
      !ref ||
      (ref.kind !== 'file-preview' &&
        ref.kind !== 'diff-preview' &&
        ref.kind !== 'file' &&
        ref.kind !== 'diff')
    ) {
      return null;
    }
    const normalizedRef =
      ref.kind === 'file'
        ? {
            kind: 'file-preview' as const,
            workspaceId: ref.workspaceId,
            path: ref.path,
            line: ref.line,
          }
        : ref.kind === 'diff'
          ? {
              kind: 'diff-preview' as const,
              workspaceId: ref.workspaceId,
              path: ref.path,
              staged: ref.staged,
            }
          : ref;
    const activeWorkspace = selectActiveWorkspace(useWorkspaceStore.getState());
    return createElement(
      Suspense,
      {
        fallback: createElement(
          'div',
          { className: 'p-4 text-xs text-text-muted' },
          '正在加载只读预览…',
        ),
      },
      createElement(LazyReadonlyFileDiffPane, {
        contentRef: normalizedRef,
        workspacePath: activeWorkspace?.rootPath ?? null,
        onClose: () => useWorkbenchLayoutStore.getState().closeSecondaryPane(),
      }),
    );
  };

  const unregFilePreview = registerPreviewRenderer('file-preview', renderPreviewPane);
  const unregDiffPreview = registerPreviewRenderer('diff-preview', renderPreviewPane);
  const unregFile = registerPreviewRenderer('file', renderPreviewPane);
  const unregDiff = registerPreviewRenderer('diff', renderPreviewPane);

  return () => {
    unregFilePreview();
    unregDiffPreview();
    unregFile();
    unregDiff();
  };
}

let hydratingInitialDesktopState = false;

export async function hydrateDesktopSessionData(signal?: AbortSignal): Promise<void> {
  if (!hasDesktopHostBridge()) return;

  try {
    const ping = await daemonSdk.system.ping(signal);
    if (signal?.aborted) return;
    if (ping?.pong) {
      daemonEventStream.setConnectionState('ready');
      useAppShellStore.getState().setDaemonConnection('ready', null, 0);
    }
  } catch (error) {
    if (signal?.aborted) return;
    useAppShellStore
      .getState()
      .setDaemonConnection(
        'disconnected',
        error instanceof Error ? error.message : String(error),
      );
    return;
  }

  hydratingInitialDesktopState = true;
  try {
    await Promise.all([
      useSettingsConfigStore.getState().hydrate(signal).catch(() => undefined),
      useWorkspaceStore.getState().hydrate(signal).catch(() => undefined),
    ]);
  } finally {
    hydratingInitialDesktopState = false;
  }

  if (signal?.aborted) return;
  const activeWs = selectActiveWorkspace(useWorkspaceStore.getState());
  await useSessionCatalogStore
    .getState()
    .loadSessions({
      workspacePath: activeWs?.rootPath,
      workspaceId: activeWs?.id,
      signal,
    })
    .catch(() => undefined);
}

export function initializeNextAppBootstrap(): BootstrapRuntimeHandle {
  const snapshot = readBootstrapAppearanceSnapshot();
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = snapshot.locale;
  }

  const initialSkin =
    BUILTIN_SKINS[snapshot.id] ??
    (snapshot.mode === 'light' ? FLINT_PAPER_SKIN : FLINT_OBSIDIAN_SKIN);
  projectSkinToDocument(initialSkin, snapshot.mode);

  const unregisterScenes = registerDefaultMvpScenes();

  const hostAttached = hasDesktopHostBridge();
  const detachDaemonEvents = hostAttached ? daemonEventStream.attach() : () => {};
  const detachAppShell = attachAppShellEventBridge(daemonEventStream);
  const detachSessionCatalog = attachSessionCatalogEventBridge();
  const detachWorkbench = attachWorkbenchLayoutEventBridge();
  const stopStreamCoordinator = chatStreamCoordinator.start();

  const controller = new AbortController();

  const unsubWorkspaceActivated = domainEventBus.on('workspace:activated', payload => {
    if (!hasDesktopHostBridge() || hydratingInitialDesktopState) return;
    void useSessionCatalogStore
      .getState()
      .loadSessions({
        workspacePath: payload.rootPath,
        workspaceId: payload.workspaceId,
      })
      .catch(() => undefined);
  });

  const unsubSessionSelected = domainEventBus.on('session:selected', payload => {
    chatStreamCoordinator.evictInactiveSessions(payload.sessionId);
  });

  const unsubSessionDeleted = domainEventBus.on('session:deleted', payload => {
    chatStreamCoordinator.evictSession(payload.sessionId);
    useChatStreamStore.getState().clearSession(payload.sessionId);
    useChatInteractionStore.getState().clearSessionInteractions(payload.sessionId);
  });

  if (hostAttached) {
    void hydrateDesktopSessionData(controller.signal);
  } else {
    useAppShellStore.getState().setDaemonConnection('ready', null, 0);
  }

  return {
    initialMode: snapshot.mode,
    locale: snapshot.locale,
    hostAttached,
    dispose: () => {
      controller.abort();
      unsubWorkspaceActivated();
      unsubSessionSelected();
      unsubSessionDeleted();
      stopStreamCoordinator();
      detachWorkbench();
      detachSessionCatalog();
      detachAppShell();
      detachDaemonEvents();
      unregisterScenes();
    },
  };
}
