import { VisualSkinSurfacePaint } from '@/infrastructure/visual-skin/VisualSkinSurfacePaint';
/**
 * WorkspaceBody — main workspace container.
 *
 * Left-right layout:
 *   .nav-area   (300px default, flex-column)
 *     NavBar        (45px — back/forward + drag + WindowControls)
 *     NavPanel      (flex:1 — navigation sidebar)
 *   .scene-area (flex:1, flex-column)
 *     SceneTopBar   (scene tabs + active-scene chrome + WindowControls)
 *     SceneViewport (flex:1 — active scene content)
 */

import React, { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useCurrentWorkspace } from '../../infrastructure/contexts/WorkspaceContext';
import { NavBar } from '../components/NavBar';
import NavPanel from '../components/NavPanel/NavPanel';
import { SceneChromeProvider } from '../components/SceneTopBar';
import WorkbenchLayout from '../workbench/WorkbenchLayout';
import { SceneViewport } from '../scenes';
import { PluginInstallerPrerequisite } from '../scenes/SceneViewport';
import TerminalActionBridge from '../scenes/terminal/TerminalActionBridge';
import { useSettingsOpenEventListener } from '../scenes/settings/v2/settingsOpenListener';
import { lazyWithRecovery } from '@/shared/utils/lazyWithRecovery';
import { RetainedMountBoundary } from '@/shared/presence';
import { useApp } from '../hooks/useApp';
import {
  dismissSettingsModal,
  resolveSettingsModalBackdropTabId,
  selectActiveSceneId,
  useSceneStore,
} from '../stores/sceneStore';
import { selectedScene } from '../workbench/scenePaneModel';
import { getSceneViewId } from '../components/SceneBar/types';
import { useI18n } from '@/infrastructure/i18n';
import { useNavResize } from './useNavResize';
import { PANEL_COMMON_CONFIG } from './panelConfig';
import { useNativeSceneBackdrop } from './useNativeSceneBackdrop';
import './WorkspaceBody.scss';

const SettingsModalOverlay = lazyWithRecovery(() => import('../scenes/settings/SettingsModalOverlay'));

const NAV_DEFAULT_WIDTH = 300;
const NAV_MIN_WIDTH = 216;
const NAV_MAX_WIDTH = 480;
const COLLAPSE_THRESHOLD = 64;

interface WorkspaceBodyProps {
  className?: string;
  isEntering?: boolean;
  isExiting?: boolean;
  onMinimize?: () => void;
  onMaximize?: () => void;
  onClose?: () => void;
  isMaximized?: boolean;
  sceneOverlay?: React.ReactNode;
}

const WorkspaceBody: React.FC<WorkspaceBodyProps> = ({
  className = '',
  isEntering = false,
  isExiting = false,
  onMinimize,
  onMaximize,
  onClose,
  isMaximized = false,
  sceneOverlay,
}) => {
  const { t } = useI18n('components');
  const navId = useId();
  const sceneSurfaceRef = useNativeSceneBackdrop();
  const { workspace: currentWorkspace } = useCurrentWorkspace();
  const { state, toggleLeftPanel } = useApp();
  useSettingsOpenEventListener();
  const activeSceneId = useSceneStore(selectActiveSceneId);
  const paneSelections = useSceneStore(state => state.paneSelections);
  const openTabs = useSceneStore(state => state.openTabs);
  const navHistory = useSceneStore(state => state.navHistory);
  const navCursor = useSceneStore(state => state.navCursor);
  const lastWorkbenchTabId = useSceneStore(state => state.lastWorkbenchTabId);
  const isSettingsSplitWithScene = (
    selectedScene(paneSelections.primary) === 'settings'
    && paneSelections.secondary.kind === 'scene'
    && paneSelections.secondary.tabId !== 'settings'
  ) || (
    selectedScene(paneSelections.secondary) === 'settings'
    && paneSelections.primary.kind === 'scene'
    && paneSelections.primary.tabId !== 'settings'
  );
  const isSettingsModalOpen = activeSceneId === 'settings' && !isSettingsSplitWithScene;
  const settingsModalBackdropTabId = useMemo(
    () => (isSettingsModalOpen
      ? resolveSettingsModalBackdropTabId({ openTabs, navHistory, navCursor, lastWorkbenchTabId })
      : null),
    [isSettingsModalOpen, lastWorkbenchTabId, navCursor, navHistory, openTabs],
  );
  const visibleWorkspaceSceneId = isSettingsModalOpen
    ? (settingsModalBackdropTabId ? getSceneViewId(settingsModalBackdropTabId) : null)
    : activeSceneId;
  const handleCloseSettingsModal = useCallback(() => {
    dismissSettingsModal();
  }, []);
  const isNavCollapsed = state.layout.leftPanelCollapsed;
  const [navWidth, setNavWidth] = useState(NAV_DEFAULT_WIDTH);
  const [navResizing, setNavResizing] = useState(false);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const navAreaRef = useRef<HTMLDivElement>(null);
  const sceneAreaRef = useRef<HTMLDivElement>(null);
  const navResize = useNavResize({
    workspaceRef,
    width: navWidth,
    minWidth: NAV_MIN_WIDTH,
    maxWidth: NAV_MAX_WIDTH,
    minSceneWidth: PANEL_COMMON_CONFIG.MIN_CENTER_WIDTH,
    collapseThreshold: COLLAPSE_THRESHOLD,
    collapsed: isNavCollapsed || isSettingsModalOpen,
    onWidthChange: setNavWidth,
    onCollapse: toggleLeftPanel,
    onResizeStateChange: setNavResizing,
  });
  // Synchronize `inert` / `aria-hidden` ONLY in `useLayoutEffect` (after child
  // `SettingsModalOverlay`'s `OverlayLayer` has already run its own
  // `useLayoutEffect` to register/unregister in `OverlayLayerStack`).
  //
  // Why this order is critical:
  // 1. On OPEN: JSX does NOT set `inert` for `isSettingsModalOpen`, so when
  //    `OverlayLayer`'s child `useLayoutEffect` calls `reconcileInert()`, it
  //    snapshots `previous.inert = false` on `navArea` (when expanded) and
  //    `sceneArea`, and applies `inert=""` while the modal is open.
  //    If `SettingsModalOverlay` is still loading through Suspense or mocked
  //    in unit tests, our parent `useLayoutEffect` ensures `navArea`/`sceneArea`
  //    still carry `inert=""` while `isSettingsModalOpen` is true.
  // 2. On CLOSE: `OverlayLayer`'s cleanup runs first and restores
  //    `previous.inert = false`; then our `useLayoutEffect` runs and guarantees
  //    both `navArea` (when expanded) and `sceneArea` have `inert` and
  //    `aria-hidden` completely cleared, eliminating any possibility of a
  //    click-dead workspace after returning from Settings.
  useLayoutEffect(() => {
    const navEl = navAreaRef.current;
    if (navEl) {
      const navHidden = isNavCollapsed || isSettingsModalOpen;
      navEl.toggleAttribute('inert', navHidden);
      if (navHidden) {
        navEl.setAttribute('aria-hidden', 'true');
      } else {
        navEl.removeAttribute('aria-hidden');
      }
    }
    const sceneEl = sceneAreaRef.current;
    if (sceneEl) {
      sceneEl.toggleAttribute('inert', isSettingsModalOpen);
      if (isSettingsModalOpen) {
        sceneEl.setAttribute('aria-hidden', 'true');
      } else {
        sceneEl.removeAttribute('aria-hidden');
      }
    }
  }, [isNavCollapsed, isSettingsModalOpen]);

  // Defensive recovery: if a retained/suspense modal transition or nested
  // overlay ever leaves `navArea` or `sceneArea` with stale `inert` after
  // Settings closes, verify synchronously and on the next animation frame
  // (and record a diagnostic warning if we had to self-heal).
  useLayoutEffect(() => {
    if (isSettingsModalOpen) return;
    const healStaleInert = (phase: 'sync' | 'raf') => {
      const navEl = navAreaRef.current;
      const sceneEl = sceneAreaRef.current;
      let healedNav = false;
      let healedScene = false;
      if (navEl && !isNavCollapsed && navEl.hasAttribute('inert')) {
        navEl.removeAttribute('inert');
        navEl.removeAttribute('aria-hidden');
        healedNav = true;
      }
      if (sceneEl && sceneEl.hasAttribute('inert')) {
        sceneEl.removeAttribute('inert');
        sceneEl.removeAttribute('aria-hidden');
        healedScene = true;
      }
      if (healedNav || healedScene) {
        globalThis.__flintDiagnostics?.record?.('settings_modal', 'stale_inert_healed', {
          phase,
          activeSceneId,
          healedNav,
          healedScene,
        });
      }
    };
    healStaleInert('sync');
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      return;
    }
    const frame = window.requestAnimationFrame(() => healStaleInert('raf'));
    return () => window.cancelAnimationFrame(frame);
  }, [activeSceneId, isNavCollapsed, isSettingsModalOpen]);

  return (
    <div
      ref={workspaceRef}
      style={{
        '--nav-width': `${navWidth}px`,
        '--nav-min-width': `${NAV_MIN_WIDTH}px`,
        '--nav-min-scene-width': `${PANEL_COMMON_CONFIG.MIN_CENTER_WIDTH}px`,
      } as React.CSSProperties}
      className={`openbitfun-workspace-body${isEntering ? ' is-entering' : ''}${isExiting ? ' is-exiting' : ''} ${className}`}
      data-openbitfun-scene="workbench"
      data-openbitfun-part="workspace"
      data-openbitfun-surface="workbench"
      data-openbitfun-skin-slot="workbench-background"
      data-openbitfun-state={isNavCollapsed ? 'collapsed' : undefined}
    >
      <VisualSkinSurfacePaint />
      <div
        className="openbitfun-workspace-body__material"
        data-openbitfun-scene="workbench"
        data-openbitfun-part="workspaceMaterial"
        data-openbitfun-theme-scope="chrome"
        aria-hidden="true"
      />

      {/* Left: nav history bar + navigation sidebar — always rendered for slide animation */}
      <div
        ref={navAreaRef}
        id={navId}
        className={`openbitfun-workspace-body__nav-area${isNavCollapsed ? ' is-collapsed' : ''}`}
        data-openbitfun-scene="workbench"
        data-openbitfun-surface="navigation"
        data-openbitfun-skin-slot="navigation-background"
        data-openbitfun-part="navArea"
        data-openbitfun-theme-scope="chrome"
        data-openbitfun-state={isNavCollapsed ? 'collapsed' : undefined}
        aria-hidden={isNavCollapsed || undefined}
        {...(isNavCollapsed ? { inert: '' } : {})}
      >
        <VisualSkinSurfacePaint />
        {!isNavCollapsed && <NavBar navId={navId} onToggleNav={toggleLeftPanel} onMaximize={onMaximize} />}
        <NavPanel className="openbitfun-workspace-body__nav-panel" />
        <div data-openbitfun-creation-slot="sidebar-footer" />
      </div>

      <TerminalActionBridge />

      {/* Resize divider — placed at workspace-body level to avoid overflow:hidden clipping */}
      {!isNavCollapsed && !isSettingsModalOpen && (
        <div
          className="openbitfun-workspace-body__nav-divider"
          {...navResize}
          role="separator"
          data-pane-divider="x"
          tabIndex={0}
          aria-label={t('canvas.resizePanes')}
          aria-orientation="vertical"
          aria-controls={navId}
          aria-valuemin={NAV_MIN_WIDTH}
          aria-valuemax={NAV_MAX_WIDTH}
          aria-valuenow={navWidth}
          data-openbitfun-scene="workbench"
          data-openbitfun-part="navDivider"
          data-openbitfun-theme-scope="chrome"
        />
      )}

      {/* Right: visual scene surface + any shell-level overlay */}
      <div
        ref={sceneAreaRef}
        className="openbitfun-workspace-body__scene-area"
        data-openbitfun-scene="workbench"
        data-openbitfun-part="sceneArea"
      >
        <div
          className="openbitfun-workspace-body__corner-underlay"
          data-openbitfun-surface-underlay="navigation"
          data-openbitfun-theme-scope="chrome"
          aria-hidden="true"
        />
        <div
          ref={sceneSurfaceRef}
          className="openbitfun-workspace-body__scene-surface"
          data-openbitfun-scene="workbench"
          data-openbitfun-surface="workbench-content"
          data-openbitfun-skin-slot="workbench-content-background"
          data-openbitfun-part="sceneSurface"
          data-openbitfun-state={visibleWorkspaceSceneId === null ? 'empty' : undefined}
        >
          <VisualSkinSurfacePaint />
          <SceneChromeProvider activeSceneId={visibleWorkspaceSceneId}>
            <div data-openbitfun-creation-slot="scene-header" />
            <WorkbenchLayout
              collapsedNav={isNavCollapsed && (
                <div className="openbitfun-workspace-body__collapsed-nav" data-openbitfun-scene="workbench" data-openbitfun-part="collapsedNav">
                  <NavBar isCollapsed navId={navId} onToggleNav={toggleLeftPanel} />
                </div>
              )}
              navigationResizing={navResizing}
              workspacePath={currentWorkspace?.rootPath}
              settingsPresentedAsModal={isSettingsModalOpen}
              settingsModalBackdropTabId={settingsModalBackdropTabId}
              onMinimize={onMinimize}
              onMaximize={onMaximize}
              onClose={onClose}
              isMaximized={isMaximized}
            >
              <SceneViewport
                paned
                workspacePath={currentWorkspace?.rootPath}
                isEntering={isEntering}
                settingsPresentedAsModal={isSettingsModalOpen}
                settingsModalBackdropTabId={settingsModalBackdropTabId}
              />
            </WorkbenchLayout>
            <div data-openbitfun-creation-slot="scene-footer" />
          </SceneChromeProvider>
        </div>
        {sceneOverlay}
      </div>

      <React.Suspense fallback={null}>
        {isSettingsModalOpen && <PluginInstallerPrerequisite active />}
        <RetainedMountBoundary present={isSettingsModalOpen} retainForMs={0} minimumRetainMs={0}>
          <SettingsModalOverlay
            isOpen={isSettingsModalOpen}
            onClose={handleCloseSettingsModal}
          />
        </RetainedMountBoundary>
      </React.Suspense>
    </div>
  );
};

export default WorkspaceBody;
