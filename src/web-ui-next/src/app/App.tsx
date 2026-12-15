import { SceneSlotsContext } from '@/domains/contracts/sceneSlots';
import { slots } from './sceneSlots';
import { VisualPane } from './lazyVisualPane';
import { Suspense, useCallback, useDeferredValue, useEffect } from 'react';
import { hasDesktopHostBridge } from '@/daemon-sdk';
import type { ContentRef } from '@/domains/contracts/layout';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { AppShell, getLazySceneComponent } from '@/shell';
import { EmptyState } from '@/ui';
import { hydrateDesktopSessionData, registerDefaultMvpScenes } from './bootstrap';

export interface AppProps {
  /** Disable global window shortcuts in isolated unit tests if desired. */
  disableShortcuts?: boolean;
}

export function App({ disableShortcuts = false }: AppProps) {
  const activeScene = useAppShellStore(s => s.activeScene);
  const activeWorkspace = useWorkspaceStore(selectActiveWorkspace);
  const activeSessionId = useSessionCatalogStore(s => s.activeSessionId);
  const unresolvedWorkspace = useWorkspaceStore(s => s.activeWorkspaceId
    ? !s.workspacesById[s.activeWorkspaceId] : hasDesktopHostBridge() && (!s.initialized || !!s.error));
  const openInSecondaryPane = useWorkbenchLayoutStore(s => s.openInSecondaryPane);
  const focusSessionInPrimary = useWorkbenchLayoutStore(s => s.focusSessionInPrimary);

  // Ensure scene registry is seeded synchronously on first render (idempotent for tests & runtime).
  if (!getLazySceneComponent('chat')) {
    registerDefaultMvpScenes();
  }

  // Keep primary workbench pane aligned with activeSessionId ("点开 ≠ 摊开").
  useEffect(() => {
    if (activeSessionId) {
      focusSessionInPrimary(activeSessionId, activeWorkspace?.id ?? null);
    }
  }, [activeSessionId, activeWorkspace?.id, focusSessionInPrimary]);

  const handleOpenPreview = useCallback(
    (contentRef: ContentRef) => {
      openInSecondaryPane(contentRef);
    },
    [openInSecondaryPane],
  );

  const handleRetryDaemon = useCallback(() => {
    void hydrateDesktopSessionData();
  }, []);

  const deferredScene = useDeferredValue(activeScene);
  const ActiveSceneComponent = getLazySceneComponent(deferredScene);

  return (
    <div data-flint-ui-next="ready" className="h-full w-full overflow-hidden bg-canvas text-text">
      <SceneSlotsContext.Provider value={slots}><AppShell
        disableShortcuts={disableShortcuts}
        onRetryDaemon={handleRetryDaemon}
        renderPrimary={slot => {
          if (deferredScene === 'chat' && slot?.contentRef?.kind === 'visual') return <Suspense fallback="正在打开图表…"><VisualPane target={slot.contentRef} placement="main" /></Suspense>;
          if (unresolvedWorkspace && deferredScene !== 'home' && deferredScene !== 'assistants') {
            return <EmptyState title="工作区上下文尚未就绪" description="未加载本机数据。请选择已打开的工作区或重试连接。" />;
          }
          if (activeWorkspace?.kind === 'remote' && ['git', 'terminal', 'sparks', 'super-agent'].includes(deferredScene)) {
            // These tools, workers and mission worktrees use host-local paths.
            return <EmptyState title="此场景暂不支持远程工作区" description="此操作需要在工作区所在主机执行，不会改用本机路径。" />;
          }
          if (!ActiveSceneComponent) {
            return (
              <div className="flex flex-1 items-center justify-center p-8">
                <EmptyState
                  title="场景未注册"
                  description={`当前场景 '${deferredScene}' 尚未在 sceneRegistry 中注册。`}
                />
              </div>
            );
          }

          return (
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center text-xs text-text-muted">
                  正在加载工作区…
                </div>
              }
            >
              <ActiveSceneComponent
                sessionId={activeSessionId}
                workspaceId={activeWorkspace?.id ?? null}
                workspacePath={activeWorkspace?.rootPath ?? null}
                workspaceKind={activeWorkspace?.kind}
                onOpenPreview={handleOpenPreview}
              />
            </Suspense>
          );
        }}
      /></SceneSlotsContext.Provider>
    </div>
  );
}
