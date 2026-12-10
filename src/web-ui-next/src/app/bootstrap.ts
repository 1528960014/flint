import { createElement, lazy, Suspense } from 'react';
import { daemonEventStream, daemonSdk, hasDesktopHostBridge } from '@/daemon-sdk';
import type { PrimarySceneProps, SceneModuleEntry } from '@/domains/contracts/navigation';
import { PRIMARY_SCENES, type PrimarySceneId } from '@/domains/contracts/primaryScenes';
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
import { VisualPane } from './lazyVisualPane';
import { binaryDocument, documentKind } from '@/domains/contracts/documentRoute';
import { ErrorCard } from '@/ui';
import {
  BUILTIN_SKINS,
  FLINT_OBSIDIAN_SKIN,
  FLINT_PAPER_SKIN,
  projectSkinToDocument,
  readBootstrapAppearanceSnapshot,
  type AppearanceMode,
} from '@/tokens';

const HtmlPreview = lazy(() => import('@/scenes/parity-extras/HtmlPreviewPanel').then(m=>({default:m.HtmlPreviewPanel})));
const BinaryPreview = lazy(() => import('./DocumentView').then(m => ({ default: m.BinaryPreview })));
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

const sceneLoaders = {
  operations: () => import('@/scenes/parity-extras/OperationsScene'),
  home: () => import('@/scenes/home'),
  assistants: () => import('@/scenes/assistants'),
  memory: () => import('@/scenes/memory'),
  chat: () => import('./ChatSurface'),
  editor: () => import('@/scenes/editor'),
  git: () => import('@/scenes/git'),
  terminal: () => import('@/scenes/terminal'),
  'super-agent': () => import('@/scenes/super-agent').then(m => ({ default: m.SuperAgentScene })),
  sparks: () => import('@/scenes/sparks').then(m => ({ default: m.SparksScene })),
} satisfies Record<PrimarySceneId, SceneModuleEntry<PrimarySceneProps>['load']>;

export function registerDefaultMvpScenes(): () => void {
  for (const { id, label } of PRIMARY_SCENES) {
    registerScene<PrimarySceneProps>({ id, label, load: sceneLoaders[id] });
  }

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
    if (!activeWorkspace || normalizedRef.workspaceId !== activeWorkspace.id) {
      return createElement(ErrorCard, { title: '预览所属工作区已切换，请重新打开文件。' });
    }
    if (activeWorkspace.kind === 'remote' && !(normalizedRef.kind === 'diff-preview' && normalizedRef.diffText !== undefined)) {
      return createElement(ErrorCard, { title: '此工作区暂不支持读取远程文件或 Git 差异', detail: '请使用 SSH 工作区的连接专用文件浏览器，不会读取本机同名路径。' });
    }
    if (normalizedRef.kind === 'file-preview' && documentKind(normalizedRef.path) === 'html') {
      return createElement(Suspense, {fallback:'正在准备隔离预览…'}, createElement(HtmlPreview, {
        key:slot.resourceId, path:normalizedRef.path, workspaceId:normalizedRef.workspaceId,
      }));
    }
    if (normalizedRef.kind === 'file-preview' && binaryDocument(documentKind(normalizedRef.path))) {
      return createElement(Suspense, {fallback: '正在加载只读预览…'}, createElement(BinaryPreview, {
        key: slot.resourceId, path: normalizedRef.path, workspaceId: normalizedRef.workspaceId,
        onClose: () => useWorkbenchLayoutStore.getState().closeSecondaryPane(),
      }));
    }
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
        key: slot.resourceId,
        contentRef: normalizedRef,
        workspacePath: activeWorkspace.rootPath,
        onClose: () => useWorkbenchLayoutStore.getState().closeSecondaryPane(),
      }),
    );
  };

  const unregVisual = registerPreviewRenderer('visual', ({contentRef}) => contentRef?.kind === 'visual'
    ? createElement(Suspense, {fallback:'正在打开图表…'},createElement(VisualPane,{target:contentRef,placement:'right'})) : null);
  const unregFilePreview = registerPreviewRenderer('file-preview', renderPreviewPane);
  const unregDiffPreview = registerPreviewRenderer('diff-preview', renderPreviewPane);
  const unregFile = registerPreviewRenderer('file', renderPreviewPane);
  const unregDiff = registerPreviewRenderer('diff', renderPreviewPane);

  return () => {
    unregVisual();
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
  if (!activeWs) {
    useSessionCatalogStore.getState().reset();
    return;
  }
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
    (Object.hasOwn(BUILTIN_SKINS, snapshot.id) ? BUILTIN_SKINS[snapshot.id] : undefined) ??
    (snapshot.mode === 'light' ? FLINT_PAPER_SKIN : FLINT_OBSIDIAN_SKIN);
  projectSkinToDocument(initialSkin, snapshot.mode);

  const unregisterScenes = registerDefaultMvpScenes();
  const systemMode = typeof window === 'undefined' ? undefined : window.matchMedia?.('(prefers-color-scheme: light)');
  const followSystem = () => {
    const settings = useSettingsConfigStore.getState();
    if (settings.appearancePreference === 'system') void settings.setAppearancePreference('system', false);
  };
  systemMode?.addEventListener('change', followSystem);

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

  // There is no workspace:activated payload when the final workspace is closed.
  // Do not leave its transcript, preview, or directory filter on an unbound shell.
  const unsubWorkspaceClosed = useWorkspaceStore.subscribe(
    state => state.activeWorkspaceId,
    (nextId, prevId) => {
      if (nextId !== null || prevId === null) return;
      useAppShellStore.getState().setActiveSpace(null);
      useSessionCatalogStore.getState().reset();
      useWorkbenchLayoutStore.getState().reset();
    },
  );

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
      unsubWorkspaceClosed();
      unsubWorkspaceActivated();
      unsubSessionSelected();
      unsubSessionDeleted();
      stopStreamCoordinator();
      detachWorkbench();
      detachSessionCatalog();
      detachAppShell();
      detachDaemonEvents();
      systemMode?.removeEventListener('change', followSystem);
      unregisterScenes();
    },
  };
}
