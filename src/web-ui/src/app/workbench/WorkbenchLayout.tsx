import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeftRight, LayoutGrid, Maximize2, Minimize2, X } from 'lucide-react';
import { Icon, IconButton, SplitView, SplitViewSurface, ToolbarGroup, Tooltip, type SplitViewHeaderGeometry } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import SceneBar from '../components/SceneBar/SceneBar';
import { getSceneViewId, type SceneTabId } from '../components/SceneBar/types';
import { SceneChromeHost } from '../components/SceneTopBar/SceneChrome';
import { useSceneStore } from '../stores/sceneStore';
import { getSceneDef, isGlobalOverlaySceneId } from '../scenes/registry';
import { useContentResourceStore } from './contentResourceStore';
import { consumeSceneTabDrag, dropSceneTab, isSceneTabDrag, readSceneTabDrag } from './sceneTabTransfer';
import { dropSessionTabOnWorkbench, isSessionTabDrag } from './canvasTabTransfer';
import { observeTabDragLifecycle } from './tabDragLifecycle';
import { sceneSelection, selectedScene, standaloneSettingsPane, type WorkbenchPane } from './scenePaneModel';
import { SceneTopBar } from '../components/SceneTopBar';
import { CanvasToolbarHost, CanvasToolbarProvider } from '../components/panels/content-canvas/CanvasToolbar';
import AuxPane from '../scenes/session/AuxPane';
import { useWorkbenchPaneLayout, workbenchSplitMode } from './workbenchPaneLayoutStore';
import { WorkbenchResizeContext } from './workbenchResize';
import { useWindowResizeLayout } from '../layout/windowResizeScheduler';
import { PANEL_COMMON_CONFIG, RIGHT_PANEL_CONFIG } from '../layout/panelConfig';
import { useSessionTabLabels } from '../hooks/useSessionTabLabels';
import {
  computeSnapCells,
  createSnapTracker,
  createSnapTree,
  SNAP_PANE_GAP,
  type SnapDropTarget,
  type SnapMultiTemplate,
  type SnapRect,
} from './snap/snapTree';
import { buildSnapSeedMembers, useWorkbenchSnapStore, type SnapMemberId } from './snap/workbenchSnapStore';
import {
  formatDropTargetLabel,
  getSnapMemberTone,
  SnapDeckContext,
  useSnapFlip,
  type SnapDeckContextValue,
} from './snap/snapDeckContext';
import { SnapPaneChrome } from './snap/SnapPaneChrome';
import {
  SnapDeckOverlay,
  type SnapAssistCandidate,
} from './snap/SnapDeckOverlay';
import { SnapLayoutPicker } from './snap/SnapLayoutPicker';
import { GlobalPageHeader } from './GlobalPageHeader';
import './snap/SnapDeck.scss';
import './WorkbenchLayout.scss';

type WorkbenchLayoutProps = React.ComponentProps<typeof SceneTopBar> & {
  workspacePath?: string;
  navigationResizing?: boolean;
  settingsPresentedAsModal?: boolean;
  settingsModalBackdropTabId?: SceneTabId | null;
  children: React.ReactNode;
};

interface PickerState {
  open: boolean;
  anchorEl: HTMLElement | null;
  memberId: SnapMemberId | null;
  cell: number | null;
  label: string;
}

/** The shell owns both content regions and their chrome, independently of scenes. */
export default function WorkbenchLayout({
  workspacePath,
  navigationResizing = false,
  settingsPresentedAsModal = false,
  settingsModalBackdropTabId = null,
  children,
  ...windowProps
}: WorkbenchLayoutProps) {
  const pane = useWorkbenchPaneLayout();
  const { t, currentLanguage } = useI18n('components');
  const { t: tCommon } = useI18n('common');
  const isZh = currentLanguage?.toLowerCase().startsWith('zh');

  const [resizing, setResizing] = useState(false);
  const [settling, setSettling] = useState(false);
  const windowMeasurementSuspended = useWindowResizeLayout(state => state.measurementSuspended);
  const resizeState = useMemo(() => ({
    resizing,
    measurementSuspended: resizing || navigationResizing || settling || windowMeasurementSuspended,
  }), [resizing, navigationResizing, settling, windowMeasurementSuspended]);

  const [offeredTab, setOfferedTab] = useState(false);
  const [dropTarget, setDropTarget] = useState<'leading' | 'trailing' | null>(null);

  const rawSelections = useSceneStore(state => state.paneSelections);
  const selections = useMemo(() => {
    if (!settingsPresentedAsModal) return rawSelections;
    const backdropSelection = settingsModalBackdropTabId
      ? sceneSelection(settingsModalBackdropTabId)
      : ({ kind: 'empty' } as const);
    return {
      primary: selectedScene(rawSelections.primary) === 'settings' ? backdropSelection : rawSelections.primary,
      secondary: selectedScene(rawSelections.secondary) === 'settings' ? backdropSelection : rawSelections.secondary,
    };
  }, [rawSelections, settingsModalBackdropTabId, settingsPresentedAsModal]);
  const openTabs = useSceneStore(state => state.openTabs);
  const pendingTabId = useSceneStore(state => state.pendingTabId);
  const lastWorkbenchTabId = useSceneStore(state => state.lastWorkbenchTabId);
  const returnToWorkbench = useSceneStore(state => state.returnToWorkbench);
  const resources = useContentResourceStore(state => state.resources);
  const sessionLabels = useSessionTabLabels(openTabs);

  const snapState = useWorkbenchSnapStore();
  const snapActive = snapState.active;

  const settingsPane = standaloneSettingsPane(selections, pane.hasSession);
  const baseMode = workbenchSplitMode(pane.mode, settingsPane);
  const mode = snapActive ? 'primary' : baseMode;
  const panelOpen = !snapActive && baseMode !== 'primary';
  const panelMaximized = !snapActive && baseMode === 'secondary';
  const hasSecondaryScenes = openTabs.some(tab => tab.pane === 'secondary');
  const canvasPane = useSceneStore(state => state.canvasPane);
  const canvasSnapCell = useMemo(() => {
    if (!snapActive) return null;
    for (const [cellKey, member] of Object.entries(snapState.members)) {
      if (member === 'canvas') return Number(cellKey);
    }
    return null;
  }, [snapActive, snapState.members]);
  const canvasActive = snapActive ? canvasSnapCell !== null : selections[canvasPane].kind === 'canvas';
  const canvasVisible = snapActive
    ? canvasSnapCell !== null
    : canvasActive && (canvasPane === 'primary' ? !panelMaximized : panelOpen);

  const leadingPane: WorkbenchPane = pane.contentSide === 'left' && panelOpen && !panelMaximized ? 'secondary' : 'primary';
  const trailingPane: WorkbenchPane = leadingPane === 'primary' ? 'secondary' : 'primary';
  const accepts = (data: DataTransfer) => isSceneTabDrag(data) || isSessionTabDrag(data);

  // Stage geometry measurement for tiled Snap Layouts
  const bodyRef = useRef<HTMLDivElement>(null);
  const stageHostRef = useRef<HTMLDivElement>(null);
  const auxBodyRef = useRef<HTMLDivElement>(null);
  const auxSurfaceRef = useRef<HTMLElement | null>(null);
  const [stageMetrics, setStageMetrics] = useState<{ width: number; height: number; offsetX: number; offsetY: number }>({
    width: 0,
    height: 0,
    offsetX: SNAP_PANE_GAP,
    offsetY: SNAP_PANE_GAP,
  });

  useLayoutEffect(() => {
    auxSurfaceRef.current = auxBodyRef.current?.parentElement ?? null;
  });

  useLayoutEffect(() => {
    const stage = stageHostRef.current;
    if (!stage) return;
    const measure = () => {
      const rect = stage.getBoundingClientRect();
      const splitRoot = stage.parentElement;
      const rootRect = splitRoot?.getBoundingClientRect();
      const width = Math.max(0, rect.width - SNAP_PANE_GAP * 2);
      const height = Math.max(0, rect.height - SNAP_PANE_GAP * 2);
      const offsetX = (rootRect ? rect.left - rootRect.left : stage.offsetLeft) + SNAP_PANE_GAP;
      const offsetY = (rootRect ? rect.top - rootRect.top : stage.offsetTop) + SNAP_PANE_GAP;
      setStageMetrics(prev => (
        prev.width === width && prev.height === height && prev.offsetX === offsetX && prev.offsetY === offsetY
          ? prev
          : { width, height, offsetX, offsetY }
      ));
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(stage);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [snapActive, mode, offeredTab]);

  const snapCells = useMemo(
    () => (snapActive && stageMetrics.width > 0 && stageMetrics.height > 0
      ? computeSnapCells(snapState.tree, { width: stageMetrics.width, height: stageMetrics.height })
      : []),
    [snapActive, snapState.tree, stageMetrics.width, stageMetrics.height],
  );

  const canvasSnapRect: SnapRect | null = canvasSnapCell !== null ? (snapCells[canvasSnapCell] ?? null) : null;
  useSnapFlip(auxSurfaceRef, canvasSnapRect, Boolean(snapActive && canvasSnapRect), resizing);

  // Picker popover state with hover open/close timers
  const [picker, setPicker] = useState<PickerState>({
    open: false,
    anchorEl: null,
    memberId: null,
    cell: null,
    label: '',
  });
  const pickerOpenTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pickerCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearPickerTimers = useCallback(() => {
    if (pickerOpenTimer.current) {
      clearTimeout(pickerOpenTimer.current);
      pickerOpenTimer.current = null;
    }
    if (pickerCloseTimer.current) {
      clearTimeout(pickerCloseTimer.current);
      pickerCloseTimer.current = null;
    }
  }, []);

  const closePicker = useCallback(() => {
    clearPickerTimers();
    setPicker(prev => (prev.open ? { ...prev, open: false } : prev));
  }, [clearPickerTimers]);

  useEffect(() => () => clearPickerTimers(), [clearPickerTimers]);

  const resolveMemberLabel = useCallback((memberId: SnapMemberId): string => {
    if (memberId === 'canvas') {
      return isZh ? '工作画布' : 'Canvas';
    }
    const sessionLabel = sessionLabels[memberId]?.title;
    if (sessionLabel) return sessionLabel;
    if (memberId.startsWith('content:')) {
      const resource = resources[memberId.slice('content:'.length)];
      if (resource?.content.title) return resource.content.title;
    }
    const def = getSceneDef(memberId);
    if (def) {
      return def.labelKey ? tCommon(def.labelKey) : def.label;
    }
    return memberId;
  }, [isZh, resources, sessionLabels, tCommon]);

  const openPickerForCell = useCallback((anchorEl: HTMLElement, memberId: SnapMemberId, cell: number | null, label: string) => {
    clearPickerTimers();
    setPicker({ open: true, anchorEl, memberId, cell, label });
  }, [clearPickerTimers]);

  const schedulePickerForCell = useCallback((anchorEl: HTMLElement, memberId: SnapMemberId, cell: number | null, label: string) => {
    clearPickerTimers();
    pickerOpenTimer.current = setTimeout(() => {
      setPicker({ open: true, anchorEl, memberId, cell, label });
    }, 280);
  }, [clearPickerTimers]);

  const scheduleHidePicker = useCallback(() => {
    clearPickerTimers();
    pickerCloseTimer.current = setTimeout(() => {
      setPicker(prev => (prev.open ? { ...prev, open: false } : prev));
    }, 200);
  }, [clearPickerTimers]);

  // Build seed members when transitioning from single/split into Snap multi-pane
  const buildSeedMembers = useCallback((primaryTarget: SnapMemberId): Record<number, SnapMemberId> => (
    buildSnapSeedMembers({
      primaryTarget,
      primarySel: selectedScene(selections.primary),
      secondarySel: selectedScene(selections.secondary),
      secondaryIsOpenCanvas: panelOpen && selections.secondary.kind === 'canvas',
      openTabs,
    })
  ), [openTabs, panelOpen, selections]);

  const handleSelectSnapTemplate = useCallback((memberId: SnapMemberId, template: SnapMultiTemplate, cell: number, opts?: { splitSide?: 'left' | 'right'; fullHeightSide?: 'left' | 'right' }) => {
    if (memberId !== 'canvas' && !useSceneStore.getState().openTabs.some(tab => tab.id === memberId)) {
      useSceneStore.getState().openScene(memberId);
    }
    useWorkbenchSnapStore.getState().snapMember(memberId, template, cell, {
      ...opts,
      seedMembers: buildSeedMembers(memberId),
    });
  }, [buildSeedMembers]);

  // Drag-to-snap state (supports both pointer-drag of SnapPaneChrome & HTML5 drag of SceneBar tabs)
  const snapTrackerRef = useRef(createSnapTracker());
  const [draggingMemberId, setDraggingMemberId] = useState<SnapMemberId | null>(null);
  const [dropPreview, setDropPreview] = useState<{ rect: SnapRect; target: SnapDropTarget } | null>(null);
  const [dragCard, setDragCard] = useState<{ x: number; y: number; label: string; tone: string; hint: string } | null>(null);

  const computeDropPreviewRect = useCallback((target: SnapDropTarget, stageBounds: SnapRect): SnapRect | null => {
    if (target.kind === 'cell') return target.previewRect;
    const previewTree = createSnapTree(target.template);
    const previewCells = computeSnapCells(previewTree, { width: stageBounds.width, height: stageBounds.height });
    return previewCells[target.cell] ?? null;
  }, []);

  const getStageInnerBounds = useCallback((): SnapRect | null => {
    const stage = stageHostRef.current ?? bodyRef.current;
    if (!stage) return null;
    const rect = stage.getBoundingClientRect();
    return {
      x: rect.left + SNAP_PANE_GAP,
      y: rect.top + SNAP_PANE_GAP,
      width: Math.max(0, rect.width - SNAP_PANE_GAP * 2),
      height: Math.max(0, rect.height - SNAP_PANE_GAP * 2),
    };
  }, []);

  const cancelMemberDragRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelMemberDragRef.current?.(), []);

  const startMemberDrag = useCallback((event: React.PointerEvent<HTMLElement>, memberId: SnapMemberId, label: string) => {
    if (event.button !== 0 || cancelMemberDragRef.current) return;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    let dragging = false;
    let latestTarget: SnapDropTarget | null = null;
    const tone = getSnapMemberTone(memberId);

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      if (!dragging) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 6) return;
        dragging = true;
        closePicker();
        snapTrackerRef.current.reset();
        document.body.classList.add('openbitfun-snap-dragging');
        setDraggingMemberId(memberId);
      }

      const bounds = getStageInnerBounds();
      if (!bounds) return;

      const snapNow = useWorkbenchSnapStore.getState();
      const layoutArg = snapNow.active
        ? { template: snapNow.template, tree: snapNow.tree, members: snapNow.members }
        : { template: 'single' as const, tree: createSnapTree('single'), members: { 0: memberId } };

      const target = snapTrackerRef.current.hit(moveEvent.clientX, moveEvent.clientY, bounds, layoutArg, memberId);
      latestTarget = target;

      const hint = target
        ? formatDropTargetLabel(target, Boolean(isZh))
        : (isZh ? '拖到边缘/角落吸附，或拖到另一格中央交换' : 'Drag to edge/corner to snap, or center to swap');
      setDragCard({ x: moveEvent.clientX, y: moveEvent.clientY, label, tone, hint });

      if (target) {
        const previewRect = computeDropPreviewRect(target, bounds);
        setDropPreview(previewRect ? { rect: previewRect, target } : null);
      } else {
        setDropPreview(null);
      }
    };

    function cleanup() {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', cleanup);
      window.removeEventListener('keydown', onKey);
      cancelMemberDragRef.current = null;
      document.body.classList.remove('openbitfun-snap-dragging');
      setDraggingMemberId(null);
      setDropPreview(null);
      setDragCard(null);
      snapTrackerRef.current.reset();
    }

    function onKey(keyEvent: KeyboardEvent) {
      if (keyEvent.key === 'Escape') {
        latestTarget = null;
        cleanup();
      }
    }

    function onCancel(cancelEvent: PointerEvent) {
      if (cancelEvent.pointerId === pointerId) cleanup();
    }

    function onUp(upEvent: PointerEvent) {
      if (upEvent.pointerId !== pointerId) return;
      const target = latestTarget;
      const didDrag = dragging;
      cleanup();
      if (!didDrag || !target) return;

      if (target.kind === 'cell') {
        useWorkbenchSnapStore.getState().placeMemberInCell(memberId, target.cell);
      } else if (target.template === 'single') {
        useWorkbenchSnapStore.getState().snapMember(memberId, 'single', 0);
        if (memberId !== 'canvas') useSceneStore.getState().activateScene(memberId);
      } else {
        handleSelectSnapTemplate(memberId, target.template, target.cell, {
          splitSide: target.splitSide,
          fullHeightSide: target.fullHeightSide,
        });
      }
    }

    cancelMemberDragRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', cleanup);
    window.addEventListener('keydown', onKey);
  }, [closePicker, computeDropPreviewRect, getStageInnerBounds, handleSelectSnapTemplate, isZh]);

  const handleToggleMaximizeCell = useCallback((cell: number) => {
    closePicker();
    const { exited, focusedMember } = useWorkbenchSnapStore.getState().toggleMaximizeCell(cell);
    if (exited && focusedMember) {
      if (focusedMember === 'canvas') useSceneStore.getState().selectCanvas();
      else useSceneStore.getState().activateScene(focusedMember);
    }
  }, [closePicker]);

  const handleRemoveCell = useCallback((cell: number) => {
    const survivor = useWorkbenchSnapStore.getState().removeCell(cell);
    if (!useWorkbenchSnapStore.getState().active && survivor) {
      if (survivor === 'canvas') useSceneStore.getState().selectCanvas();
      else useSceneStore.getState().activateScene(survivor);
    }
  }, []);

  const handleFocusCell = useCallback((cell: number) => {
    useWorkbenchSnapStore.getState().focusCell(cell);
    const member = useWorkbenchSnapStore.getState().members[cell];
    if (member && member !== 'canvas') {
      const tab = useSceneStore.getState().openTabs.find(tItem => tItem.id === member);
      if (tab) {
        useSceneStore.setState({ activeTabId: member });
      }
    }
  }, []);

  // Snap Assist candidates: open non-global tabs not currently placed + quick built-in workspace tools
  const assistCandidates = useMemo<SnapAssistCandidate[]>(() => {
    if (!snapActive) return [];
    const placed = new Set<string>(Object.values(snapState.members));
    const placedViews = new Set<string>(
      Object.values(snapState.members).map(id => (id === 'canvas' ? 'canvas' : getSceneViewId(id))),
    );
    const list: SnapAssistCandidate[] = [];
    const pushCandidate = (id: SnapMemberId, subtitle?: string) => {
      if (placed.has(id)) return;
      if (list.some(item => item.id === id)) return;
      list.push({ id, label: resolveMemberLabel(id), subtitle });
    };

    for (const tab of openTabs) {
      if (isGlobalOverlaySceneId(tab.id)) continue;
      pushCandidate(tab.id, isZh ? '已打开' : 'Open');
    }
    if (!placed.has('canvas')) {
      pushCandidate('canvas', isZh ? '文件与上下文画布' : 'Contextual canvas');
    }
    for (const quickId of ['browser', 'terminal', 'git'] as const) {
      if (!placedViews.has(quickId)) {
        pushCandidate(quickId, isZh ? '快捷打开' : 'Quick open');
      }
    }
    return list;
  }, [isZh, openTabs, resolveMemberLabel, snapActive, snapState.members]);

  const handleFillAssistCell = useCallback((cell: number, memberId: SnapMemberId) => {
    if (memberId !== 'canvas' && !useSceneStore.getState().openTabs.some(tab => tab.id === memberId)) {
      useSceneStore.getState().openScene(memberId);
    }
    useWorkbenchSnapStore.getState().placeMemberInCell(memberId, cell);
  }, []);

  const handleDismissAssistCell = useCallback((cell: number) => {
    const snapNow = useWorkbenchSnapStore.getState();
    const remaining = Object.values(snapNow.members);
    if (remaining.length <= 1) {
      handleRemoveCell(cell);
    } else if (remaining.length === 2) {
      useWorkbenchSnapStore.setState({
        template: 'halves',
        tree: createSnapTree('halves'),
        members: { 0: remaining[0], 1: remaining[1] },
        focusedCell: 0,
      });
    } else {
      handleRemoveCell(cell);
    }
  }, [handleRemoveCell]);

  // Listen to tab drag lifecycle for header drops and HTML5 drag-to-snap on the stage
  useEffect(() => {
    const offer = (event: DragEvent) => setOfferedTab(Boolean(event.dataTransfer && accepts(event.dataTransfer)));
    const clear = () => {
      setOfferedTab(false);
      setDropTarget(null);
      setDropPreview(null);
      snapTrackerRef.current.reset();
    };
    const stopDragListener = observeTabDragLifecycle(offer, clear);
    const stop = onSurfaceActivated(() => {
      cancelMemberDragRef.current?.();
      clear();
    });
    return () => {
      stopDragListener();
      stop();
    };
  }, []);

  useLayoutEffect(() => {
    setSettling(true);
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setSettling(false));
    });
    return () => cancelAnimationFrame(frame);
  }, [mode, snapActive, snapState.template, pane.contentSide, pane.displayMode, pane.preferredRightPaneWidth, pane.preferredOverlayWidth, navigationResizing]);

  const layoutToggleLabel = t('canvas.toggleRightPanel');
  const maximizeLabel = t(panelMaximized ? 'canvas.restorePanel' : 'canvas.maximizePanel');
  const leadingTabId = selectedScene(selections[leadingPane]);
  const leadingSceneId = leadingTabId ? getSceneViewId(leadingTabId) : null;
  const isSessionTabActive = leadingSceneId === 'session';
  const showRightPanelToggle = !snapActive && settingsPane === null && (isSessionTabActive || panelOpen);

  // Full-screen global page overlay mode: clean topbar with "Return to workbench" instead of capsule pile-up
  const isStandaloneGlobalPage = Boolean(
    !snapActive && !panelOpen && leadingTabId && isGlobalOverlaySceneId(leadingTabId),
  );
  const canShowSnapButton = Boolean(!isStandaloneGlobalPage && (leadingTabId || snapActive));
  const currentPickerTargetId: SnapMemberId = useMemo(() => {
    if (snapActive) {
      return snapState.members[snapState.focusedCell] ?? Object.values(snapState.members)[0] ?? 'canvas';
    }
    return leadingTabId ?? 'canvas';
  }, [leadingTabId, snapActive, snapState.focusedCell, snapState.members]);

  const dropOnPane = (event: React.DragEvent, location: WorkbenchPane) => {
    if (!accepts(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (isSceneTabDrag(event.dataTransfer)) void dropSceneTab(event.dataTransfer, location);
    else dropSessionTabOnWorkbench(event.dataTransfer, undefined, location);
  };

  // HTML5 drag-to-snap when dragging a SceneBar tab into the canvas edges/corners
  const handleStageDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!isSceneTabDrag(event.dataTransfer)) return;
    const bounds = getStageInnerBounds();
    if (!bounds) return;
    const draggedId = readSceneTabDrag(event.dataTransfer) ?? 'dragging-tab';
    const layoutArg = snapActive
      ? { template: snapState.template, tree: snapState.tree, members: snapState.members as Record<number, string> }
      : {
          template: 'single' as const,
          tree: createSnapTree('single'),
          members: (leadingTabId ? { 0: leadingTabId } : {}) as Record<number, string>,
        };
    const target = snapTrackerRef.current.hit(event.clientX, event.clientY, bounds, layoutArg, draggedId);
    if (!target) {
      if (dropPreview) setDropPreview(null);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const previewRect = computeDropPreviewRect(target, bounds);
    if (previewRect) {
      setDropPreview({ rect: previewRect, target });
    }
  };

  const handleStageDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (!isSceneTabDrag(event.dataTransfer)) return;
    const activePreview = dropPreview;
    setDropPreview(null);
    snapTrackerRef.current.reset();
    if (!activePreview) return;
    const draggedId = consumeSceneTabDrag(event.dataTransfer);
    if (!draggedId) return;
    event.preventDefault();
    event.stopPropagation();

    const { target } = activePreview;
    if (target.kind === 'cell') {
      useWorkbenchSnapStore.getState().placeMemberInCell(draggedId, target.cell);
    } else if (target.template === 'single') {
      useWorkbenchSnapStore.getState().snapMember(draggedId, 'single', 0);
      useSceneStore.getState().activateScene(draggedId);
    } else {
      handleSelectSnapTemplate(draggedId, target.template, target.cell, {
        splitSide: target.splitSide,
        fullHeightSide: target.fullHeightSide,
      });
    }
  };

  const snapContextValue = useMemo<SnapDeckContextValue>(() => ({
    active: snapActive,
    resizing,
    template: snapState.template,
    members: snapState.members,
    focusedCell: snapState.focusedCell,
    cells: snapCells,
    stageOffset: { x: stageMetrics.offsetX, y: stageMetrics.offsetY },
    draggingMemberId,
    resolveMemberLabel,
    focusCell: handleFocusCell,
    toggleMaximizeCell: handleToggleMaximizeCell,
    removeCell: handleRemoveCell,
    startMemberDrag,
    openPickerForCell: (anchor, memberId, cell, label) => openPickerForCell(anchor, memberId, cell, label),
    schedulePickerForCell: (anchor, memberId, cell, label) => schedulePickerForCell(anchor, memberId, cell, label),
    scheduleHidePicker,
  }), [
    draggingMemberId,
    handleFocusCell,
    handleRemoveCell,
    handleToggleMaximizeCell,
    openPickerForCell,
    resizing,
    resolveMemberLabel,
    scheduleHidePicker,
    schedulePickerForCell,
    snapActive,
    snapCells,
    snapState.focusedCell,
    snapState.members,
    snapState.template,
    stageMetrics.offsetX,
    stageMetrics.offsetY,
    startMemberDrag,
  ]);

  const renderGlobalPageTopbar = () => {
    if (!isStandaloneGlobalPage || !leadingTabId) return null;
    const suspendedCount = snapState.suspendedForGlobalPage ? Object.keys(snapState.members).length : 0;
    const returnTargetTab =
      (lastWorkbenchTabId ? openTabs.find(tab => tab.id === lastWorkbenchTabId && !isGlobalOverlaySceneId(tab.id)) : undefined)
      ?? [...openTabs]
        .filter(tab => !isGlobalOverlaySceneId(tab.id))
        .sort((a, b) => b.lastUsed - a.lastUsed)[0];
    const hasReturnTarget = Boolean(snapState.suspendedForGlobalPage || returnTargetTab);
    const returnHintTitle = returnTargetTab
      ? sessionLabels[returnTargetTab.id]?.title
        || (returnTargetTab.contentId ? resources[returnTargetTab.contentId]?.content.title : undefined)
        || (() => {
          const def = getSceneDef(returnTargetTab.id);
          return def?.labelKey ? tCommon(def.labelKey) : def?.label;
        })()
      : undefined;

    const isReturning = Boolean(
      pendingTabId && (
        pendingTabId === returnTargetTab?.id
        || (snapState.suspendedForGlobalPage && Object.values(snapState.members).includes(pendingTabId))
      ),
    );
    const returnTargetSessionId = returnTargetTab?.session?.sessionId;
    const handlePrewarmReturn = returnTargetSessionId
      ? () => {
          void import('@/flow_chat/services/FlowChatManager')
            .then(({ flowChatManager }) => flowChatManager.prewarmHistoricalSession?.(returnTargetSessionId))
            .catch(() => undefined);
        }
      : undefined;

    return (
      <GlobalPageHeader
        sceneId={leadingTabId}
        hasReturnTarget={hasReturnTarget}
        returnHintTitle={returnHintTitle}
        suspendedPaneCount={suspendedCount}
        isReturning={isReturning}
        onPrewarmReturn={handlePrewarmReturn}
        onReturn={returnToWorkbench}
      />
    );
  };

  const renderSnapTopStrip = () => {
    const entries = Object.entries(snapState.members).sort((a, b) => Number(a[0]) - Number(b[0]));
    return (
      <div className="openbitfun-snap-top-strip" data-testid="workbench-snap-top-strip">
        {entries.map(([cellKey, memberId]) => {
          const cell = Number(cellKey);
          const label = resolveMemberLabel(memberId);
          const isFocused = snapState.focusedCell === cell;
          return (
            <div
              key={`${cell}:${memberId}`}
              className={`openbitfun-snap-top-strip__chip${isFocused ? ' is-focused' : ''}`}
              data-snap-tone={getSnapMemberTone(memberId)}
              role="button"
              tabIndex={0}
              onClick={() => handleFocusCell(cell)}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleFocusCell(cell);
                }
              }}
            >
              <span className="openbitfun-snap-pane-header__dot" aria-hidden="true" />
              <span className="openbitfun-snap-top-strip__label">{label}</span>
              <button
                type="button"
                className="openbitfun-snap-top-strip__close"
                aria-label={isZh ? `从分屏移出 ${label}` : `Remove ${label}`}
                onClick={e => {
                  e.stopPropagation();
                  handleRemoveCell(cell);
                }}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
    );
  };

  const renderTabs = (location: WorkbenchPane) => <div className="openbitfun-workbench-layout__pane-tabs"
    data-openbitfun-scene="workbench" data-openbitfun-part="paneTabs">
    {(location === 'primary' || hasSecondaryScenes) && (
      <SceneBar pane={location} showDropHint={false} hideInactiveGlobalTabs />
    )}
    {location === canvasPane && <div className="openbitfun-workbench-layout__canvas-tabs" data-openbitfun-scene="workbench" data-openbitfun-part="canvasTabs" data-shortcut-scope="canvas" data-canvas-mode="agent"
      onPointerDownCapture={() => useSceneStore.getState().selectCanvas()}
      onFocusCapture={() => useSceneStore.getState().selectCanvas()}>
      <CanvasToolbarHost />
    </div>}
  </div>;

  const snapPickerTrigger = canShowSnapButton ? (
    <Tooltip content={isZh ? '多栏分屏布局（悬停或点击选择）' : 'Multi-pane Snap Layouts'} placement="bottom">
      <IconButton
        size="xs"
        variant="quiet"
        aria-label={isZh ? '多栏分屏布局' : 'Snap Layouts'}
        aria-pressed={snapActive}
        data-testid="workbench-snap-picker-trigger"
        icon={<Icon glyph={LayoutGrid} size="sm" />}
        onClick={event => {
          event.stopPropagation();
          if (picker.open && picker.anchorEl === event.currentTarget) {
            closePicker();
          } else {
            openPickerForCell(
              event.currentTarget,
              currentPickerTargetId,
              snapActive ? snapState.focusedCell : null,
              resolveMemberLabel(currentPickerTargetId),
            );
          }
        }}
        onMouseEnter={event => {
          schedulePickerForCell(
            event.currentTarget,
            currentPickerTargetId,
            snapActive ? snapState.focusedCell : null,
            resolveMemberLabel(currentPickerTargetId),
          );
        }}
        onMouseLeave={scheduleHidePicker}
      />
    </Tooltip>
  ) : null;

  const header = (geometry: SplitViewHeaderGeometry) => <SceneTopBar {...windowProps} columnClassName={snapActive ? undefined : geometry.columnClassName}
    panelOpen={panelOpen}
    panelMaximized={panelMaximized}
    mainTabs={snapActive
      ? renderSnapTopStrip()
      : isStandaloneGlobalPage
        ? renderGlobalPageTopbar()
        : renderTabs(leadingPane)}
    mainSceneId={snapActive ? null : leadingSceneId}
    tabDragActive={offeredTab}
    tabDropTarget={dropTarget}
    onTabDragOver={(event, side) => {
      if (!accepts(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      setOfferedTab(true);
      setDropTarget(side);
    }}
    onTabDragLeave={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropTarget(null);
    }}
    onMainDragOver={event => {
      if (!accepts(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    }}
    onMainDrop={event => dropOnPane(event, leadingPane)}
    panelTabs={<>
      {panelOpen && renderTabs(trailingPane)}
      {panelOpen && <SceneChromeHost className="openbitfun-scene-top-bar__actions" sceneId={selectedScene(selections[trailingPane]) ? getSceneViewId(selectedScene(selections[trailingPane])!) : null} />}
    </>}
    onPanelDragOver={event => {
      if (!accepts(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    }}
    onPanelDrop={event => dropOnPane(event, trailingPane)}
    panelToggle={(showRightPanelToggle || canShowSnapButton) && <ToolbarGroup gap="sm">
      {snapPickerTrigger}
      {snapActive && (
        <Tooltip content={isZh ? '退出多栏返回单栏' : 'Exit multi-pane layout'} placement="bottom">
          <IconButton
            size="xs"
            variant="quiet"
            aria-label={isZh ? '退出多栏返回单栏' : 'Exit multi-pane layout'}
            data-testid="workbench-snap-exit"
            icon={<Icon glyph={Minimize2} size="sm" />}
            onClick={() => handleToggleMaximizeCell(snapState.focusedCell)}
          />
        </Tooltip>
      )}
      {showRightPanelToggle && panelOpen && <Tooltip content={maximizeLabel}>
        <IconButton size="xs" aria-label={maximizeLabel} aria-pressed={panelMaximized}
          data-testid="workbench-maximize-panel" icon={<Icon glyph={panelMaximized ? Minimize2 : Maximize2} size="sm" />}
          onClick={pane.toggleMaximized} />
      </Tooltip>}
      {showRightPanelToggle && <Tooltip content={layoutToggleLabel} placement="bottom">
        <IconButton
          size="xs"
          variant="quiet"
          aria-label={layoutToggleLabel}
          aria-pressed={panelOpen}
          data-testid="workbench-toggle-panel"
          data-openbitfun-component="workbench-layout"
          data-openbitfun-part="layoutToggle"
          data-openbitfun-state={panelOpen ? 'dualPane' : 'focused'}
          icon={<Icon name="sidebar-right" size="sm" aria-hidden />}
          onClick={pane.toggleContent}
        />
      </Tooltip>}
    </ToolbarGroup>}
  />;

  const auxSnapStyle: React.CSSProperties | undefined = snapActive && canvasSnapRect
    ? {
        left: stageMetrics.offsetX + canvasSnapRect.x,
        top: stageMetrics.offsetY + canvasSnapRect.y,
        width: canvasSnapRect.width,
        height: canvasSnapRect.height,
      }
    : undefined;

  return (
    <WorkbenchResizeContext.Provider value={resizeState}>
      <SnapDeckContext.Provider value={snapContextValue}>
        <CanvasToolbarProvider>
          <div
            ref={bodyRef}
            className="openbitfun-workbench-layout__body"
            data-openbitfun-scene="workbench"
            data-openbitfun-part="contentLayout"
            data-snap-active={snapActive ? 'true' : undefined}
            onDragOver={handleStageDragOver}
            onDrop={handleStageDrop}
          >
            <SplitView
              header={header}
              mode={mode}
              layout={snapActive ? 'split' : pane.displayMode}
              secondarySide={pane.contentSide}
              rightSize={pane.displayMode === 'overlay' ? pane.preferredOverlayWidth : pane.preferredRightPaneWidth}
              minLeftSize={PANEL_COMMON_CONFIG.MIN_CENTER_WIDTH}
              minRightSize={RIGHT_PANEL_CONFIG.COMPACT_WIDTH}
              maxRightSize={RIGHT_PANEL_CONFIG.MAX_WIDTH}
              defaultRightSize={RIGHT_PANEL_CONFIG.COMFORTABLE_DEFAULT}
              onRightSizeChange={pane.displayMode === 'overlay' ? pane.resizeOverlay : pane.resizeRightPane}
              onResizeStateChange={setResizing}
              dividerLabel={t('canvas.resizePanes')}
              dividerActions={<Tooltip content={t('canvas.swapPanes')} placement="top">
                <IconButton size="sm" aria-label={t('canvas.swapPanes')}
                  icon={<Icon glyph={ArrowLeftRight} size="sm" />} onClick={pane.swapPanes} />
              </Tooltip>}
              surfaces={<>
                {(snapActive || offeredTab || Boolean(dropPreview) || Boolean(dragCard)) && (
                  <div ref={stageHostRef} className="openbitfun-snap-stage-host">
                    <SnapDeckOverlay
                      stageRef={stageHostRef}
                      active={snapActive}
                      template={snapState.template}
                      tree={snapState.tree}
                      members={snapState.members}
                      stageSize={{ width: stageMetrics.width, height: stageMetrics.height }}
                      assistCandidates={assistCandidates}
                      dropPreview={dropPreview}
                      dragCard={dragCard}
                      onCommitTree={tree => useWorkbenchSnapStore.getState().setTree(tree)}
                      onResetRatios={() => useWorkbenchSnapStore.getState().resetRatios()}
                      onResizeStateChange={setResizing}
                      onFillAssistCell={handleFillAssistCell}
                      onDismissAssistCell={handleDismissAssistCell}
                    />
                  </div>
                )}
                {children}
                <SplitViewSurface
                  pane={snapActive ? 'primary' : canvasPane}
                  active={canvasActive}
                  style={auxSnapStyle}
                  className={[
                    snapActive && canvasSnapCell !== null && snapState.focusedCell === canvasSnapCell && 'is-snap-focused',
                    snapActive && draggingMemberId === 'canvas' && 'is-snap-dragging',
                  ].filter(Boolean).join(' ') || undefined}
                  data-snap-surface={snapActive ? 'true' : undefined}
                  data-snap-cell={snapActive && canvasSnapCell !== null ? canvasSnapCell : undefined}
                  data-snap-hidden={snapActive && canvasSnapCell === null ? 'true' : undefined}
                  data-snap-tone={snapActive ? 'canvas' : undefined}
                  aria-label={t('canvas.contentPane')}
                  data-shortcut-scope="canvas"
                  onPointerDownCapture={() => {
                    if (snapActive && canvasSnapCell !== null) handleFocusCell(canvasSnapCell);
                    else useSceneStore.getState().focusPane(canvasPane);
                  }}
                  onFocusCapture={() => {
                    if (snapActive && canvasSnapCell !== null) handleFocusCell(canvasSnapCell);
                    else useSceneStore.getState().focusPane(canvasPane);
                  }}
                >
                  {snapActive && canvasSnapCell !== null && (
                    <SnapPaneChrome key="__snap_chrome" cell={canvasSnapCell} memberId="canvas" />
                  )}
                  {/* Keep the appearance address while the canvas moves between stable surface slots. */}
                  <div
                    ref={auxBodyRef}
                    key="__aux_body"
                    className="openbitfun-workbench-layout__auxiliary openbitfun-snap-pane-body"
                    data-openbitfun-scene="session"
                    data-openbitfun-part="auxiliary"
                  >
                    <AuxPane
                      workspacePath={workspacePath}
                      externalToolbar
                      isSceneActive={canvasVisible}
                      terminalResizeSuspended={resizeState.measurementSuspended}
                      resizeSuspended={resizeState.measurementSuspended}
                    />
                  </div>
                </SplitViewSurface>
              </>}
            />
          </div>
          <SnapLayoutPicker
            open={picker.open}
            anchorEl={picker.anchorEl}
            targetLabel={picker.label}
            currentTemplate={snapActive ? snapState.template : null}
            currentCell={snapActive ? picker.cell : null}
            onSelect={(template, cell) => {
              const targetId = picker.memberId ?? currentPickerTargetId;
              handleSelectSnapTemplate(targetId, template, cell);
            }}
            onClose={closePicker}
            onPopoverEnter={clearPickerTimers}
            onPopoverLeave={scheduleHidePicker}
          />
        </CanvasToolbarProvider>
      </SnapDeckContext.Provider>
    </WorkbenchResizeContext.Provider>
  );
}
