import { Suspense, useCallback, useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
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
  const setActiveScene = useAppShellStore(s => s.setActiveScene);
  const activeWorkspace = useWorkspaceStore(selectActiveWorkspace);
  const { activeSessionId, createSession } = useSessionCatalogStore(
    useShallow(s => ({
      activeSessionId: s.activeSessionId,
      createSession: s.createSession,
    })),
  );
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

  const handleCreateSession = useCallback(async () => {
    setActiveScene('chat');
    await createSession({
      workspacePath: activeWorkspace?.rootPath,
      workspaceId: activeWorkspace?.id,
      assistantId: activeWorkspace?.assistantId,
    }).catch(() => undefined);
  }, [
    activeWorkspace?.assistantId,
    activeWorkspace?.id,
    activeWorkspace?.rootPath,
    createSession,
    setActiveScene,
  ]);

  const handleRetryDaemon = useCallback(() => {
    void hydrateDesktopSessionData();
  }, []);

  const ActiveSceneComponent = getLazySceneComponent(activeScene);

  return (
    <div data-flint-ui-next="ready" className="h-full w-full overflow-hidden bg-canvas text-text">
      <AppShell
        disableShortcuts={disableShortcuts}
        onCreateSession={handleCreateSession}
        onRetryDaemon={handleRetryDaemon}
        renderPrimary={() => {
          if (!ActiveSceneComponent) {
            return (
              <div className="flex flex-1 items-center justify-center p-8">
                <EmptyState
                  title="场景未注册"
                  description={`当前场景 '${activeScene}' 尚未在 sceneRegistry 中注册。`}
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
                onOpenPreview={handleOpenPreview}
              />
            </Suspense>
          );
        }}
      />
    </div>
  );
}
