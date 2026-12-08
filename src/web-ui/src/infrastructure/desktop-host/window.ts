import * as tauriWebview from '@tauri-apps/api/webview';
import * as tauriWindow from '@tauri-apps/api/window';
import { getDesktopHostBridge, isElectronDesktopHost } from './runtime';
import type {
  DesktopFileDropPayload,
  DesktopHostUnlisten,
  DesktopMonitorWorkArea,
  DesktopOpenWindowOptions,
  DesktopWindowBoundsInput,
  DesktopWindowCorner,
  DesktopWindowGeometry,
  DesktopWindowPositionInput,
  DesktopWindowResizeDirection,
  DesktopWindowSizeInput,
  DesktopWindowSummary,
  DesktopWindowTitleBarStyle,
} from './types';

export interface DesktopWindowController {
  show(): Promise<void>;
  setFocus(): Promise<void>;
  setWebviewFocus(): Promise<void>;
  minimize(): Promise<void>;
  maximize(): Promise<void>;
  unmaximize(): Promise<void>;
  close(): Promise<void>;
  isVisible(): Promise<boolean>;
  isMinimized(): Promise<boolean>;
  isMaximized(): Promise<boolean>;
  isFullscreen(): Promise<boolean>;
  startDragging(): Promise<void>;
  onResized(listener: () => void): Promise<DesktopHostUnlisten>;
  onFocusChanged(listener: (focused: boolean) => void): Promise<DesktopHostUnlisten>;
}

export function getDesktopWindowController(): DesktopWindowController {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    const win = bridge.window;
    return {
      show: () => (win?.show ? win.show() : Promise.resolve()),
      setFocus: () => (win?.setFocus ? win.setFocus() : Promise.resolve()),
      setWebviewFocus: () => (win?.setFocus ? win.setFocus() : Promise.resolve()),
      minimize: () => (win?.minimize ? win.minimize() : Promise.resolve()),
      maximize: () => (win?.maximize ? win.maximize() : Promise.resolve()),
      unmaximize: () => (win?.unmaximize ? win.unmaximize() : Promise.resolve()),
      close: () => (win?.close ? win.close() : Promise.resolve()),
      isVisible: () => (win?.isVisible ? win.isVisible() : Promise.resolve(true)),
      isMinimized: () => (win?.isMinimized ? win.isMinimized() : Promise.resolve(false)),
      isMaximized: () => (win?.isMaximized ? win.isMaximized() : Promise.resolve(false)),
      isFullscreen: () => (win?.isFullscreen ? win.isFullscreen() : Promise.resolve(false)),
      startDragging: () => (win?.startDragging ? win.startDragging() : Promise.resolve()),
      onResized: listener =>
        win?.onResized ? Promise.resolve(win.onResized(listener)) : Promise.resolve(() => {}),
      onFocusChanged: listener =>
        win?.onFocusChanged ? Promise.resolve(win.onFocusChanged(listener)) : Promise.resolve(() => {}),
    };
  }

  const appWindow = tauriWindow.getCurrentWindow();
  return {
    show: () => appWindow.show(),
    setFocus: () => appWindow.setFocus(),
    setWebviewFocus: () => tauriWebview.getCurrentWebview().setFocus(),
    minimize: () => appWindow.minimize(),
    maximize: () => appWindow.maximize(),
    unmaximize: () => appWindow.unmaximize(),
    close: () => appWindow.close(),
    isVisible: () => appWindow.isVisible(),
    isMinimized: () => appWindow.isMinimized(),
    isMaximized: () => appWindow.isMaximized(),
    isFullscreen: () => appWindow.isFullscreen(),
    startDragging: () => appWindow.startDragging(),
    onResized: listener => appWindow.onResized(() => listener()),
    onFocusChanged: listener => appWindow.onFocusChanged(ev => listener(Boolean(ev?.payload))),
  };
}

export function showDesktopWindow(): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return bridge.window?.show ? bridge.window.show() : Promise.resolve();
  }
  return tauriWindow.getCurrentWindow().show();
}

export function focusDesktopWindow(): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return bridge.window?.setFocus ? bridge.window.setFocus() : Promise.resolve();
  }
  return tauriWindow.getCurrentWindow().setFocus();
}

export function isDesktopWindowVisible(): Promise<boolean> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return bridge.window?.isVisible ? bridge.window.isVisible() : Promise.resolve(true);
  }
  return tauriWindow.getCurrentWindow().isVisible();
}

export function isDesktopWindowMinimized(): Promise<boolean> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return bridge.window?.isMinimized ? bridge.window.isMinimized() : Promise.resolve(false);
  }
  return tauriWindow.getCurrentWindow().isMinimized();
}

export function isDesktopWindowMaximized(): Promise<boolean> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return bridge.window?.isMaximized ? bridge.window.isMaximized() : Promise.resolve(false);
  }
  return tauriWindow.getCurrentWindow().isMaximized();
}

export function isDesktopWindowFullscreen(): Promise<boolean> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return bridge.window?.isFullscreen ? bridge.window.isFullscreen() : Promise.resolve(false);
  }
  return tauriWindow.getCurrentWindow().isFullscreen();
}

export function startDesktopWindowDrag(): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return bridge.window?.startDragging ? bridge.window.startDragging() : Promise.resolve();
  }
  return tauriWindow.getCurrentWindow().startDragging();
}

export function startDesktopWindowResizeDrag(
  direction: DesktopWindowResizeDirection,
): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return bridge.window?.startResizeDragging
      ? bridge.window.startResizeDragging(direction)
      : Promise.resolve();
  }
  return tauriWindow.getCurrentWindow().startResizeDragging(direction);
}

export function onDesktopWindowResized(
  listener: () => void,
): Promise<DesktopHostUnlisten> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return bridge.window?.onResized
      ? Promise.resolve(bridge.window.onResized(listener))
      : Promise.resolve(() => {});
  }
  return tauriWindow.getCurrentWindow().onResized(() => listener());
}

export function onDesktopWindowFocusChanged(
  listener: (focused: boolean) => void,
): Promise<DesktopHostUnlisten> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return bridge.window?.onFocusChanged
      ? Promise.resolve(bridge.window.onFocusChanged(listener))
      : Promise.resolve(() => {});
  }
  return tauriWindow.getCurrentWindow().onFocusChanged(ev => listener(Boolean(ev?.payload)));
}

export async function subscribeDesktopFileDrop(
  handler: (payload: DesktopFileDropPayload) => void,
): Promise<{
  unlisten: DesktopHostUnlisten;
  getScaleFactor: () => Promise<number>;
}> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    const win = bridge.window;
    const unlisten = win?.onDragDropEvent
      ? await Promise.resolve(win.onDragDropEvent(handler))
      : () => {};
    return {
      unlisten,
      // Electron's preload emits drag positions scaled by `window.devicePixelRatio`
      // (`displayScale * zoomFactor`), whereas `win.scaleFactor()` only reports
      // the OS display scale. Prefer `window.devicePixelRatio` when available so
      // hit-testing stays aligned even when page zoom != 100%.
      getScaleFactor: async () => {
        if (
          typeof window !== 'undefined' &&
          typeof window.devicePixelRatio === 'number' &&
          Number.isFinite(window.devicePixelRatio) &&
          window.devicePixelRatio > 0
        ) {
          return window.devicePixelRatio;
        }
        return win?.scaleFactor ? win.scaleFactor() : 1;
      },
    };
  }

  const webview = tauriWebview.getCurrentWebview();
  const unlisten = await webview.onDragDropEvent(event => {
    handler(event.payload as DesktopFileDropPayload);
  });
  return {
    unlisten,
    getScaleFactor: () => webview.window.scaleFactor(),
  };
}

export function getDesktopPathForFile(file: File): string | null {
  const win = getDesktopHostBridge()?.window;
  if (win?.getPathForFile) {
    const resolved = win.getPathForFile(file);
    return resolved && resolved.length > 0 ? resolved : null;
  }
  const legacyPath = (file as File & { path?: unknown }).path;
  return typeof legacyPath === 'string' && legacyPath.length > 0 ? legacyPath : null;
}

export async function getWindowGeometry(): Promise<DesktopWindowGeometry> {
  const win = getDesktopHostBridge()?.window;
  if (win?.getGeometry) {
    return win.getGeometry();
  }
  if (isElectronDesktopHost()) {
    return {
      x: typeof window !== 'undefined' ? window.screenX || 0 : 0,
      y: typeof window !== 'undefined' ? window.screenY || 0 : 0,
      innerWidth: typeof window !== 'undefined' ? window.innerWidth || 0 : 0,
      innerHeight: typeof window !== 'undefined' ? window.innerHeight || 0 : 0,
      outerWidth: typeof window !== 'undefined' ? window.outerWidth || 0 : 0,
      outerHeight: typeof window !== 'undefined' ? window.outerHeight || 0 : 0,
      scaleFactor: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
      isMaximized: false,
      isDecorated: undefined,
    };
  }
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const appWindow = getCurrentWindow();
  const [position, innerSize, outerSize, scaleFactor, isMaximized, isDecorated] = await Promise.all([
    appWindow.outerPosition(),
    appWindow.innerSize(),
    appWindow.outerSize(),
    appWindow.scaleFactor(),
    appWindow.isMaximized(),
    (async () => {
      try {
        const candidate = appWindow as unknown as { isDecorated?: () => Promise<boolean> };
        if (typeof candidate.isDecorated === 'function') {
          return await candidate.isDecorated();
        }
      } catch {
        // Ignore on platforms where isDecorated is unsupported.
      }
      return undefined;
    })(),
  ]);
  return {
    x: position.x,
    y: position.y,
    innerWidth: innerSize.width,
    innerHeight: innerSize.height,
    outerWidth: outerSize.width,
    outerHeight: outerSize.height,
    scaleFactor,
    isMaximized,
    isDecorated,
  };
}

export async function getCurrentMonitorWorkArea(): Promise<DesktopMonitorWorkArea | null> {
  const win = getDesktopHostBridge()?.window;
  if (win?.getCurrentMonitorWorkArea) {
    return win.getCurrentMonitorWorkArea();
  }
  if (isElectronDesktopHost()) {
    return null;
  }
  const { currentMonitor } = await import('@tauri-apps/api/window');
  const monitor = await currentMonitor();
  if (!monitor) {
    return null;
  }
  return {
    position: { x: monitor.position.x, y: monitor.position.y },
    size: { width: monitor.size.width, height: monitor.size.height },
    ...(monitor.workArea
      ? {
          workArea: {
            position: { x: monitor.workArea.position.x, y: monitor.workArea.position.y },
            size: { width: monitor.workArea.size.width, height: monitor.workArea.size.height },
          },
        }
      : {}),
    scaleFactor: monitor.scaleFactor,
  };
}

export async function setWindowSize(size: DesktopWindowSizeInput): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.setSize) {
    await win.setSize(size);
    return;
  }
  if (isElectronDesktopHost()) {
    return;
  }
  const [{ getCurrentWindow }, { LogicalSize, PhysicalSize }] = await Promise.all([
    import('@tauri-apps/api/window'),
    import('@tauri-apps/api/dpi'),
  ]);
  const dpiSize =
    size.unit === 'logical'
      ? new LogicalSize(size.width, size.height)
      : new PhysicalSize(size.width, size.height);
  await getCurrentWindow().setSize(dpiSize);
}

export async function setWindowPosition(position: DesktopWindowPositionInput): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.setPosition) {
    await win.setPosition(position);
    return;
  }
  if (isElectronDesktopHost()) {
    return;
  }
  const [{ getCurrentWindow }, { LogicalPosition, PhysicalPosition }] = await Promise.all([
    import('@tauri-apps/api/window'),
    import('@tauri-apps/api/dpi'),
  ]);
  const dpiPosition =
    position.unit === 'logical'
      ? new LogicalPosition(position.x, position.y)
      : new PhysicalPosition(position.x, position.y);
  await getCurrentWindow().setPosition(dpiPosition);
}

export async function setWindowBounds(bounds: DesktopWindowBoundsInput): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.setBounds) {
    await win.setBounds(bounds);
    return;
  }
  if (isElectronDesktopHost()) {
    return;
  }
  if (bounds.width !== undefined && bounds.height !== undefined) {
    await setWindowSize({
      width: bounds.width,
      height: bounds.height,
      unit: bounds.unit,
    });
  }
  if (bounds.x !== undefined && bounds.y !== undefined) {
    await setWindowPosition({
      x: bounds.x,
      y: bounds.y,
      unit: bounds.unit,
    });
  }
}

export async function setWindowMinSize(size: DesktopWindowSizeInput | null): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.setMinSize) {
    await win.setMinSize(size);
    return;
  }
  if (isElectronDesktopHost()) {
    return;
  }
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  if (size === null) {
    await getCurrentWindow().setMinSize(null);
    return;
  }
  const { LogicalSize, PhysicalSize } = await import('@tauri-apps/api/dpi');
  const dpiSize =
    size.unit === 'logical'
      ? new LogicalSize(size.width, size.height)
      : new PhysicalSize(size.width, size.height);
  await getCurrentWindow().setMinSize(dpiSize);
}

export async function setWindowResizable(resizable: boolean): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.setResizable) {
    await win.setResizable(resizable);
    return;
  }
  if (isElectronDesktopHost()) {
    return;
  }
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().setResizable(resizable);
}

export async function setWindowDecorations(decorations: boolean): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.setDecorations) {
    await win.setDecorations(decorations);
    return;
  }
  if (isElectronDesktopHost()) {
    return;
  }
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().setDecorations(decorations);
}

export async function setWindowSkipTaskbar(skip: boolean): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.setSkipTaskbar) {
    await win.setSkipTaskbar(skip);
    return;
  }
  if (isElectronDesktopHost()) {
    return;
  }
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().setSkipTaskbar(skip);
}

export async function setWindowAlwaysOnTop(alwaysOnTop: boolean): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.setAlwaysOnTop) {
    await win.setAlwaysOnTop(alwaysOnTop);
    return;
  }
  if (isElectronDesktopHost()) {
    return;
  }
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().setAlwaysOnTop(alwaysOnTop);
}

export async function setWindowTitleBarStyle(style: DesktopWindowTitleBarStyle): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.setTitleBarStyle) {
    await win.setTitleBarStyle(style);
    return;
  }
  if (isElectronDesktopHost()) {
    return;
  }
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().setTitleBarStyle(style);
}

export async function centerWindow(): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.center) {
    await win.center();
    return;
  }
  if (isElectronDesktopHost()) {
    return;
  }
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().center();
}

export async function focusWindow(): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.setFocus) {
    await win.setFocus();
    return;
  }
  if (isElectronDesktopHost()) {
    return;
  }
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().setFocus();
}

export async function maximizeWindow(): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.maximize) {
    await win.maximize();
    return;
  }
  if (isElectronDesktopHost()) {
    return;
  }
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().maximize();
}

export async function unmaximizeWindow(): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.unmaximize) {
    await win.unmaximize();
    return;
  }
  if (isElectronDesktopHost()) {
    return;
  }
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().unmaximize();
}

export async function openDesktopAuxiliaryWindow(
  options: DesktopOpenWindowOptions,
): Promise<DesktopWindowSummary | null> {
  const win = getDesktopHostBridge()?.window;
  if (win?.openAuxiliaryWindow) {
    return win.openAuxiliaryWindow(options);
  }
  return null;
}

export async function closeDesktopWindowByLabel(label: string): Promise<boolean> {
  const win = getDesktopHostBridge()?.window;
  if (win?.closeWindowByLabel) {
    return win.closeWindowByLabel(label);
  }
  return false;
}

export async function focusDesktopWindowByLabel(label: string): Promise<boolean> {
  const win = getDesktopHostBridge()?.window;
  if (win?.focusWindowByLabel) {
    return win.focusWindowByLabel(label);
  }
  return false;
}

export async function listDesktopOpenWindows(): Promise<DesktopWindowSummary[]> {
  const win = getDesktopHostBridge()?.window;
  if (win?.listOpenWindows) {
    return win.listOpenWindows();
  }
  return [];
}

export async function snapDesktopWindowToCorner(
  label: string,
  corner: DesktopWindowCorner,
): Promise<boolean> {
  const win = getDesktopHostBridge()?.window;
  if (win?.snapWindowToCorner) {
    return win.snapWindowToCorner(label, corner);
  }
  return false;
}
