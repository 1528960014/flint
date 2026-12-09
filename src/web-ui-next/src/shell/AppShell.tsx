import { Suspense, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { PaneSlot } from '@/domains/contracts/layout';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { ConnectionBanner, EmptyState, SplitPane } from '@/ui';
import { RightPreviewSlot } from './RightPreviewSlot';
import { getLazySceneComponent } from './sceneRegistry';
import { useGlobalShortcuts } from './shortcuts';
import { Sidebar } from './Sidebar';
import { TopBar } from './TopBar';

export interface AppShellProps {
  /** Primary workspace content (e.g. ChatScene wired by Phase 2B App.tsx). */
  children?: ReactNode;
  /** Optional render callback for the primary slot. */
  renderPrimary?: (primarySlot: PaneSlot | undefined) => ReactNode;
  /** Optional render callback for the right read-only preview slot. */
  renderPreview?: (secondarySlot: PaneSlot) => ReactNode;
  /** Optional top bar trailing actions. */
  topBarRightSlot?: ReactNode;
  /** Optional custom new-session handler shared by Sidebar, Shortcuts, and Ctrl+K. */
  onCreateSession?: () => Promise<void> | void;
  /** Optional retry callback for the daemon connection banner. */
  onRetryDaemon?: () => void;
  /** Disable global window keyboard listeners if needed in isolated tests. */
  disableShortcuts?: boolean;
}

export function AppShell({
  children,
  renderPrimary,
  renderPreview,
  topBarRightSlot,
  onCreateSession,
  onRetryDaemon,
  disableShortcuts = false,
}: AppShellProps) {
  const {
    activeScene,
    settingsOpen,
    searchOpen,
    daemonState,
    daemonDetail,
    connectionBannerDismissed,
    toasts,
    dismissToast,
  } = useAppShellStore(
    useShallow(s => ({
      activeScene: s.activeScene,
      settingsOpen: s.settingsOpen,
      searchOpen: s.searchOpen,
      daemonState: s.daemonState,
      daemonDetail: s.daemonDetail,
      connectionBannerDismissed: s.connectionBannerDismissed,
      toasts: s.toasts,
      dismissToast: s.dismissToast,
    })),
  );

  const { primarySlot, secondaryVisible, secondaryWidth } = useWorkbenchLayoutStore(
    useShallow(s => ({
      primarySlot: s.panesById.primary,
      secondaryVisible: s.secondaryVisible,
      secondaryWidth: s.secondaryWidth,
    })),
  );

  useGlobalShortcuts({ onNewSession: onCreateSession, enabled: !disableShortcuts });

  const RegisteredScene =
    !children && !renderPrimary ? getLazySceneComponent(activeScene) : null;

  const primaryContent = renderPrimary ? (
    renderPrimary(primarySlot)
  ) : children ? (
    children
  ) : RegisteredScene ? (
    <Suspense
      fallback={
        <div className="flex flex-1 items-center justify-center text-xs text-text-muted">
          正在加载场景…
        </div>
      }
    >
      <RegisteredScene />
    </Suspense>
  ) : (
    <div className="flex flex-1 items-center justify-center p-8">
      <EmptyState
        title="主工作区已就绪"
        description="点击左侧会话或按 Ctrl+K 搜索命令；Phase 2B 注册 ChatScene 后将自动挂载于此。"
      />
    </div>
  );

  const LazySettingsOverlay = settingsOpen ? getLazySceneComponent('settings') : null;
  const LazySearchOverlay = searchOpen ? getLazySceneComponent('search') : null;

  return (
    <div
      data-flint-shell="ready"
      className="flex h-full w-full flex-col overflow-hidden bg-canvas text-text"
    >
      {daemonState !== 'ready' && !connectionBannerDismissed ? (
        <ConnectionBanner
          state={daemonState}
          detail={daemonDetail}
          onRetry={onRetryDaemon}
        />
      ) : null}

      <TopBar rightSlot={topBarRightSlot} />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <Sidebar onCreateSession={onCreateSession} />
        <SplitPane
          primary={primaryContent}
          secondary={<RightPreviewSlot renderContent={renderPreview} />}
          secondaryVisible={secondaryVisible}
          secondaryWidth={secondaryWidth}
        />
      </div>

      {LazySettingsOverlay ? (
        <Suspense fallback={null}>
          <LazySettingsOverlay />
        </Suspense>
      ) : null}
      {LazySearchOverlay ? (
        <Suspense fallback={null}>
          <LazySearchOverlay onCreateSession={onCreateSession} />
        </Suspense>
      ) : null}

      {toasts.length > 0 ? (
        <div
          aria-live="polite"
          className="pointer-events-none fixed right-4 bottom-4 z-50 flex flex-col gap-2"
        >
          {toasts.map(toast => (
            <button
              key={toast.id}
              type="button"
              onClick={() => dismissToast(toast.id)}
              className="pointer-events-auto min-w-[240px] max-w-sm rounded-xl border border-border bg-surface-elevated px-3.5 py-2.5 text-left shadow-xl cursor-pointer"
            >
              <div className="text-xs font-semibold text-text">{toast.title}</div>
              {toast.description ? (
                <div className="mt-0.5 text-[11px] text-text-muted">{toast.description}</div>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
