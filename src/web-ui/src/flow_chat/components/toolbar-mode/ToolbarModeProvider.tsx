import React, { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  centerWindow,
  focusWindow,
  getCurrentMonitorWorkArea,
  getDesktopHostBridge,
  getWindowGeometry,
  isDesktopHostRuntime,
  maximizeWindow,
  setWindowAlwaysOnTop,
  setWindowDecorations,
  setWindowMinSize,
  setWindowPosition,
  setWindowResizable,
  setWindowSize,
  setWindowSkipTaskbar,
  setWindowTitleBarStyle,
  unmaximizeWindow,
} from '@/infrastructure/desktop-host';
import { createLogger } from '@/shared/utils/logger';
import {
  MAIN_WINDOW_DEFAULT_SIZE,
  MAIN_WINDOW_MIN_SIZE,
  TOOLBAR_COMPACT_MIN,
  TOOLBAR_COMPACT_SIZE,
  TOOLBAR_EXPANDED_MIN,
  TOOLBAR_EXPANDED_SIZE,
  ToolbarModeContext,
  type SavedWindowState,
  type ToolbarModeContextType,
  type ToolbarModeState,
} from './ToolbarModeContext';
import { resolveToolbarWindowGeometry } from './toolbarWindowGeometry';

const log = createLogger('ToolbarModeContext');

interface ToolbarModeProviderProps {
  children: ReactNode;
}

const isDesktopMacOS = (): boolean => {
  const bridgePlatform = getDesktopHostBridge()?.platform;
  if (bridgePlatform) {
    return bridgePlatform === 'darwin';
  }
  const hasDesktopHost = isDesktopHostRuntime();
  return (
    hasDesktopHost &&
    typeof navigator !== 'undefined' &&
    typeof navigator.platform === 'string' &&
    navigator.platform.toUpperCase().includes('MAC')
  );
};

const setMainWindowTransientGeometry = async (transient: boolean): Promise<void> => {
  const { systemAPI } = await import('@/infrastructure/api/service-api/SystemAPI');
  await systemAPI.setMainWindowTransientGeometry(transient);
};

const restoreMainWindowFromToolbarMode = async (
  saved: SavedWindowState | null,
  isMacOS: boolean,
): Promise<void> => {
  // Remove the toolbar constraint before restoring the normal bounds. The
  // standard client minimum is re-applied once restoration completes.
  await setWindowMinSize(null);

  if (isMacOS) {
    try {
      await setWindowTitleBarStyle('overlay');
    } catch (error) {
      log.debug('Failed to restore macOS overlay title bar (early, ignored)', error);
    }
  } else if (saved?.isDecorated === true) {
    try {
      await setWindowDecorations(true);
    } catch (error) {
      log.debug('Failed to restore window decorations (ignored)', error);
    }
  }

  await Promise.all([
    setWindowResizable(true),
    setWindowSkipTaskbar(false),
  ]);

  if (saved) {
    await setWindowPosition({ x: saved.x, y: saved.y, unit: saved.unit });
    await setWindowSize({ width: saved.width, height: saved.height, unit: saved.unit });

    if (saved.isMaximized) {
      await maximizeWindow();
    }
  } else {
    await setWindowSize({
      width: MAIN_WINDOW_DEFAULT_SIZE.width,
      height: MAIN_WINDOW_DEFAULT_SIZE.height,
      unit: 'logical',
    });
    await centerWindow();
  }

  await setWindowMinSize({
    width: MAIN_WINDOW_MIN_SIZE.width,
    height: MAIN_WINDOW_MIN_SIZE.height,
    unit: 'logical',
  });

  if (isMacOS) {
    try {
      await setWindowTitleBarStyle('overlay');
      await new Promise<void>((resolve) => setTimeout(resolve, 60));
      await setWindowTitleBarStyle('overlay');
    } catch (error) {
      log.debug('Failed to re-apply macOS overlay title bar (ignored)', error);
    }
  }

  // Keep the native side in transient mode until all normal geometry has been
  // restored. Turning this off persists only the final standard-client state.
  await setWindowAlwaysOnTop(false);
  await setMainWindowTransientGeometry(false);
  await focusWindow();
};

export const ToolbarModeProvider: React.FC<ToolbarModeProviderProps> = ({ children }) => {
  const [isToolbarMode, setIsToolbarMode] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [isPinned, setIsPinned] = useState(false);
  const [toolbarState, setToolbarState] = useState<ToolbarModeState>({
    sessionId: null,
    sessionTitle: null,
    isProcessing: false,
    latestContent: '',
    latestToolName: null,
    hasPendingConfirmation: false,
    pendingToolId: null,
    hasError: false,
    todoProgress: null,
  });

  const savedWindowStateRef = useRef<SavedWindowState | null>(null);

  const enableToolbarMode = useCallback(async () => {
    const isMacOS = isDesktopMacOS();

    try {
      window.dispatchEvent(new CustomEvent('toolbar-mode-activating'));

      // setSize restores the inner size, so capture innerWidth/innerHeight.
      // Using outerSize here grows decorated windows on every mode round-trip.
      const windowGeometry = await getWindowGeometry();

      // BrowserWindow keeps DIP bounds; the Electron geometry bridge reports them
      // multiplied by the source display scale. Do not let the display under the
      // floating toolbar reinterpret these pixels when restoring the main window.
      const bridge = getDesktopHostBridge();
      const captureScale = bridge?.window?.getGeometry ? windowGeometry.scaleFactor || 1 : 1;
      const savedCoord = (value: number) => bridge ? Math.round(value / captureScale) : value;
      savedWindowStateRef.current = {
        unit: bridge ? 'logical' : 'physical',
        x: savedCoord(windowGeometry.x),
        y: savedCoord(windowGeometry.y),
        width: savedCoord(windowGeometry.innerWidth),
        height: savedCoord(windowGeometry.innerHeight),
        isMaximized: windowGeometry.isMaximized,
        isDecorated: windowGeometry.isDecorated,
      };

      await import('./ToolbarMode');

      // Persist the current normal bounds before any compact-window mutation.
      await setMainWindowTransientGeometry(true);
      setIsToolbarMode(true);
      setIsExpanded(true);

      if (windowGeometry.isMaximized) {
        await unmaximizeWindow();
      }

      const monitor = await getCurrentMonitorWorkArea();
      const geometry = resolveToolbarWindowGeometry({
        monitor,
        targetSize: TOOLBAR_EXPANDED_SIZE,
        minSize: TOOLBAR_EXPANDED_MIN,
      });
      await setWindowMinSize({ width: geometry.minWidth, height: geometry.minHeight, unit: 'physical' });
      await setWindowSize({ width: geometry.width, height: geometry.height, unit: 'physical' });
      await setWindowPosition({ x: geometry.x, y: geometry.y, unit: 'physical' });
      await setWindowResizable(true);
      await setWindowAlwaysOnTop(true);
      await setWindowSkipTaskbar(true);

      if (isMacOS) {
        try {
          await setWindowTitleBarStyle('overlay');
        } catch {
        }
      } else if (windowGeometry.isDecorated === true) {
        // Windows main window is already created undecorated; avoid redundant
        // SetWindowLong/SWP_FRAMECHANGED frame rebuilds when already false.
        await setWindowDecorations(false);
      }
    } catch (error) {
      log.error('Failed to enable toolbar mode', error);
      setIsToolbarMode(false);
      setIsExpanded(false);
      try {
        await restoreMainWindowFromToolbarMode(savedWindowStateRef.current, isMacOS);
        savedWindowStateRef.current = null;
      } catch (restoreError) {
        // The native transient flag intentionally remains active if rollback
        // cannot finish, so a partial floating geometry is never persisted.
        log.error('Failed to restore main window after toolbar mode activation error', restoreError);
      }
    } finally {
      window.dispatchEvent(new CustomEvent('toolbar-mode-activation-finished'));
    }
  }, []);

  const disableToolbarMode = useCallback(async () => {
    const isMacOS = isDesktopMacOS();

    try {
      setIsToolbarMode(false);
      setIsExpanded(false);
      await restoreMainWindowFromToolbarMode(savedWindowStateRef.current, isMacOS);
      savedWindowStateRef.current = null;
    } catch (error) {
      log.error('Failed to disable toolbar mode', error);
    }
  }, []);

  const toggleToolbarMode = useCallback(async () => {
    if (isToolbarMode) {
      await disableToolbarMode();
    } else {
      await enableToolbarMode();
    }
  }, [disableToolbarMode, enableToolbarMode, isToolbarMode]);

  const toggleExpanded = useCallback(async () => {
    if (!isToolbarMode) return;

    const newIsExpanded = !isExpanded;

    try {
      const targetSize = newIsExpanded ? TOOLBAR_EXPANDED_SIZE : TOOLBAR_COMPACT_SIZE;
      const minSize = newIsExpanded ? TOOLBAR_EXPANDED_MIN : TOOLBAR_COMPACT_MIN;
      const [currentGeometry, monitor] = await Promise.all([
        getWindowGeometry(),
        getCurrentMonitorWorkArea(),
      ]);
      const geometry = resolveToolbarWindowGeometry({
        monitor,
        targetSize,
        minSize,
        anchor: {
          x: currentGeometry.x,
          y: currentGeometry.y,
          width: currentGeometry.outerWidth,
          height: currentGeometry.outerHeight,
        },
        fallbackPosition: {
          x: currentGeometry.x,
          y: Math.max(0, currentGeometry.y + currentGeometry.outerHeight - targetSize.height),
        },
      });
      setIsExpanded(newIsExpanded);

      await setWindowMinSize({ width: geometry.minWidth, height: geometry.minHeight, unit: 'physical' });
      await setWindowSize({ width: geometry.width, height: geometry.height, unit: 'physical' });
      await setWindowPosition({ x: geometry.x, y: geometry.y, unit: 'physical' });
    } catch (error) {
      log.error('Failed to toggle expanded state', { newIsExpanded, error });
    }
  }, [isExpanded, isToolbarMode]);

  const setPinned = useCallback((pinned: boolean) => {
    setIsPinned(pinned);
  }, []);

  const togglePinned = useCallback(() => {
    setIsPinned((prev) => !prev);
  }, []);

  const updateToolbarState = useCallback((updates: Partial<ToolbarModeState>) => {
    setToolbarState((prev) => ({ ...prev, ...updates }));
  }, []);

  useEffect(() => {
    return () => {
      // No background timers to clean up here; window state is restored by user actions.
    };
  }, []);

  const value: ToolbarModeContextType = useMemo(() => ({
    isToolbarMode,
    isExpanded,
    isPinned,
    enableToolbarMode,
    disableToolbarMode,
    toggleToolbarMode,
    toggleExpanded,
    setPinned,
    togglePinned,
    toolbarState,
    updateToolbarState,
  }), [
    isToolbarMode,
    isExpanded,
    isPinned,
    enableToolbarMode,
    disableToolbarMode,
    toggleToolbarMode,
    toggleExpanded,
    setPinned,
    togglePinned,
    toolbarState,
    updateToolbarState,
  ]);

  return <ToolbarModeContext.Provider value={value}>{children}</ToolbarModeContext.Provider>;
};
