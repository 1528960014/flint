import './shell-motion.css';
import { memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { hasDesktopHostBridge } from '@/daemon-sdk';
import { observeAssistantDirectory } from '@/domains/assistantDirectory';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import type { PaneSlot } from '@/domains/contracts/layout';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { spaceThemeStyle } from '@/tokens';
import { Button, Sheet, SheetClose, SheetContent, SheetTitle, ToastProvider, ToastViewport, ConnectionBanner, EmptyState, MotionProvider, SharedElement, cn } from '@/ui';
import { DraftGuardDialog } from './DraftGuardDialog';
import { ControlScope } from '@/ui/feedback/OverflowHint';
import { DesktopRail, type Peek } from './DesktopRail';
import { ShellOverlay } from './ShellOverlay';
import { PreviewFace, WorkbenchPanes } from './WorkbenchPanes';
import { getLazySceneComponent } from './sceneRegistry';
import { useGlobalShortcuts } from './shortcuts';
import { Sidebar } from './Sidebar';
import { useShellPanes } from './useShellPanes';
import { TopBar } from './TopBar';
import { useDraftUnloadGuard } from './useDraftUnloadGuard';

const ShellBar = memo(TopBar);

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

export function AppShell(props: AppShellProps) {
  return (
    <ControlScope><MotionProvider features="max"><ShellContents {...props} /></MotionProvider></ControlScope>
  );
}

// Keep LazyMotion above store subscriptions. Its context value otherwise
// invalidates every motion host when only a shell pane or overlay changes.
const ShellNotices = memo(function ShellNotices() {
  const toasts = useAppShellStore(s => s.toasts);
  const notices = useMemo(() => toasts.map(({ durationMs, ...notice }) => ({ ...notice, timeoutMs: durationMs })), [toasts]);
  return <ToastProvider notices={notices} limit={5} onDismiss={useAppShellStore.getState().dismissToast}>
    <ToastViewport label="工作台通知" closeLabel="关闭通知" />
  </ToastProvider>;
});

function ShellContents({
  children,
  renderPrimary,
  renderPreview,
  topBarRightSlot,
  onCreateSession,
  onRetryDaemon,
  disableShortcuts = false,
}: AppShellProps) {
  const {
    activeScene, sidebarOpen, sidebarWidth,
    settingsOpen,
    searchOpen,
    daemonState,
    daemonDetail,
    connectionBannerDismissed,
  } = useAppShellStore(
    useShallow(s => ({
      activeScene: s.activeScene, sidebarOpen: s.sidebarOpen, sidebarWidth: s.sidebarWidth,
      settingsOpen: s.settingsOpen,
      searchOpen: s.searchOpen,
      daemonState: s.daemonState,
      daemonDetail: s.daemonDetail,
      connectionBannerDismissed: s.connectionBannerDismissed,
    })),
  );

  const { primarySlot, secondarySlot, secondaryVisible, secondaryWidth } = useWorkbenchLayoutStore(
    useShallow(s => ({
      primarySlot: s.panesById.primary, secondarySlot: s.panesById.secondary,
      secondaryVisible: s.secondaryVisible,
      secondaryWidth: s.secondaryWidth,
    })),
  );

  const initialized = useWorkspaceStore(s => s.initialized);
  useEffect(() => {
    if (initialized && hasDesktopHostBridge()) return observeAssistantDirectory();
  }, [initialized]);

  const panes = useShellPanes(sidebarWidth, secondaryWidth, secondaryVisible, secondarySlot, settingsOpen || searchOpen);
  const layoutId = useId();
  const activeWorkspace = useWorkspaceStore(selectActiveWorkspace);
  const workspace = activeWorkspace?.id ?? null;
  const [peek, setPeek] = useState<Peek>(null);
  const peekBlocked = settingsOpen || searchOpen || panes.previewSheet;
  useLayoutEffect(() => {
    if (sidebarOpen || peekBlocked || panes.compactRail) setPeek(null);
  }, [sidebarOpen, peekBlocked, panes.compactRail]);
  useDraftUnloadGuard();
  useGlobalShortcuts({ onNewSession: onCreateSession, onToggleSidebar: panes.toggleRail, enabled: !disableShortcuts });

  const RegisteredScene =
    !children && !renderPrimary ? getLazySceneComponent(activeScene) : null;

  // Shell-only changes (peek, menus, toasts, preview) must not render the entire active scene.
  const primaryContent = useMemo(() => renderPrimary ? (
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
        description="选择左侧场景，或按 Ctrl+K 搜索命令。"
      />
    </div>
  ), [renderPrimary, primarySlot, children, RegisteredScene]);
  const { setRailSheet, setPreviewSheet } = panes;
  const closeRailSheet = useCallback(() => setRailSheet(false), [setRailSheet]);
  const showPreview = useCallback(() => setPreviewSheet(true), [setPreviewSheet]);
  const railPinned = !panes.compactRail && sidebarOpen;

  return (
    <div
      data-flint-shell="ready"
      style={spaceThemeStyle(activeWorkspace?.id, activeWorkspace?.metadata?.spaceColor)}
      className="flint-space flint-space-rail flex h-full w-full flex-col overflow-hidden text-text"
    >
      <ShellBar rightSlot={topBarRightSlot} sidebarExpanded={panes.compactRail ? panes.railSheet : sidebarOpen}
        sidebarPeeking={!sidebarOpen && !panes.compactRail && !peekBlocked && !!peek} sidebarToggleRef={panes.railToggle}
        onToggleSidebar={panes.toggleRail}
        onRevealPreview={panes.compactPreview && secondaryVisible ? showPreview : undefined} />

      {daemonState !== 'ready' && !connectionBannerDismissed ? (
        <ConnectionBanner
          state={daemonState}
          detail={daemonDetail}
          onRetry={onRetryDaemon}
        />
      ) : null}

      <div ref={panes.row} className="flex min-h-0 flex-1 overflow-hidden">
        {panes.compactRail ? (
          <Sheet open={panes.railSheet} onOpenChange={panes.setRailSheet}>
            <SheetContent keepMounted side="start" finalFocus={panes.railToggle} className="flex max-w-full flex-col bg-sidebar" style={{ width: sidebarWidth }}>
              <div className="flex items-center justify-between px-3 pt-2">
                <SheetTitle>工作台导航</SheetTitle>
                <SheetClose render={<Button size="icon" variant="ghost" aria-label="收起导航" />}><X size={16} /></SheetClose>
              </div>
              <Sidebar inSheet interactive={panes.railSheet} onCreateSession={onCreateSession} onNavigate={closeRailSheet} />
            </SheetContent>
          </Sheet>
        ) : <DesktopRail fixed={sidebarOpen} width={sidebarWidth} blocked={!sidebarOpen && peekBlocked} peek={peek}
          setPeek={setPeek} toggle={panes.railToggle} onCreateSession={onCreateSession} />}
        <SharedElement
          ref={panes.workArea}
          layout="position"
          layoutId={layoutId}
          className={cn(
            'flex min-h-0 min-w-0 flex-1 pb-[var(--flint-frame-gap)] pe-[var(--flint-frame-gap)]',
            !railPinned && 'ps-[var(--flint-frame-gap)]',
          )}
        >
          <div data-slot="workbench-frame" className="flint-workbench-frame flex min-h-0 min-w-0 flex-1 overflow-hidden">
            <WorkbenchPanes key={workspace} scene={activeScene} primary={primaryContent} slot={secondarySlot}
              renderPreview={renderPreview} visible={secondaryVisible} compact={panes.compactPreview} width={secondaryWidth} />
          </div>
        </SharedElement>
        {panes.compactPreview && <Sheet open={panes.previewSheet && secondaryVisible} onOpenChange={open => {
          panes.setPreviewSheet(open);
          if (!open) useWorkbenchLayoutStore.getState().closeSecondaryPane();
        }}>
          <SheetContent finalFocus={panes.origin} className="flex min-w-0 flex-col bg-surface">
            <SheetTitle className="sr-only">只读预览</SheetTitle><PreviewFace key={workspace} slot={secondarySlot} renderPreview={renderPreview} />
          </SheetContent>
        </Sheet>}
      </div>

      <ShellOverlay name="settings" open={settingsOpen} superseded={searchOpen} dismiss={useAppShellStore.getState().closeSettings} />
      <ShellOverlay name="search" open={searchOpen} superseded={settingsOpen}
        dismiss={() => useAppShellStore.getState().setSearchOpen(false)} onCreateSession={onCreateSession} onToggleSidebar={panes.toggleRail} />

      <DraftGuardDialog />

      <ShellNotices />
    </div>
  );
}
