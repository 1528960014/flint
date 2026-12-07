import * as tauriWebview from '@tauri-apps/api/webview';
import * as tauriWindow from '@tauri-apps/api/window';
import { getDesktopHostBridge } from './runtime';
import type {
  DesktopFileDropPayload,
  DesktopHostUnlisten,
  DesktopWindowResizeDirection,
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
  onResized(listener: () => void): Promise<DesktopHostUnlisten>;
}

export function getDesktopWindowController(): DesktopWindowController {
  const win = getDesktopHostBridge()?.window;
  if (win) {
    return {
      show: () => (win.show ? win.show() : Promise.resolve()),
      setFocus: () => (win.setFocus ? win.setFocus() : Promise.resolve()),
      setWebviewFocus: () => (win.setFocus ? win.setFocus() : Promise.resolve()),
      minimize: () => (win.minimize ? win.minimize() : Promise.resolve()),
      maximize: () => (win.maximize ? win.maximize() : Promise.resolve()),
      unmaximize: () => (win.unmaximize ? win.unmaximize() : Promise.resolve()),
      close: () => (win.close ? win.close() : Promise.resolve()),
      isVisible: () => (win.isVisible ? win.isVisible() : Promise.resolve(true)),
      isMinimized: () => (win.isMinimized ? win.isMinimized() : Promise.resolve(false)),
      isMaximized: () => (win.isMaximized ? win.isMaximized() : Promise.resolve(false)),
      isFullscreen: () => (win.isFullscreen ? win.isFullscreen() : Promise.resolve(false)),
      onResized: listener =>
        win.onResized ? Promise.resolve(win.onResized(listener)) : Promise.resolve(() => {}),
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
    onResized: listener => appWindow.onResized(() => listener()),
  };
}

export function showDesktopWindow(): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.show) {
    return win.show();
  }
  return tauriWindow.getCurrentWindow().show();
}

export function focusDesktopWindow(): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.setFocus) {
    return win.setFocus();
  }
  return tauriWindow.getCurrentWindow().setFocus();
}

export function isDesktopWindowVisible(): Promise<boolean> {
  const win = getDesktopHostBridge()?.window;
  if (win?.isVisible) {
    return win.isVisible();
  }
  return tauriWindow.getCurrentWindow().isVisible();
}

export function isDesktopWindowMinimized(): Promise<boolean> {
  const win = getDesktopHostBridge()?.window;
  if (win?.isMinimized) {
    return win.isMinimized();
  }
  return tauriWindow.getCurrentWindow().isMinimized();
}

export function isDesktopWindowMaximized(): Promise<boolean> {
  const win = getDesktopHostBridge()?.window;
  if (win?.isMaximized) {
    return win.isMaximized();
  }
  return tauriWindow.getCurrentWindow().isMaximized();
}

export function isDesktopWindowFullscreen(): Promise<boolean> {
  const win = getDesktopHostBridge()?.window;
  if (win?.isFullscreen) {
    return win.isFullscreen();
  }
  return tauriWindow.getCurrentWindow().isFullscreen();
}

export function startDesktopWindowDrag(): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.startDragging) {
    return win.startDragging();
  }
  return tauriWindow.getCurrentWindow().startDragging();
}

export function startDesktopWindowResizeDrag(
  direction: DesktopWindowResizeDirection,
): Promise<void> {
  const win = getDesktopHostBridge()?.window;
  if (win?.startResizeDragging) {
    return win.startResizeDragging(direction);
  }
  return tauriWindow.getCurrentWindow().startResizeDragging(direction);
}

export function onDesktopWindowResized(
  listener: () => void,
): Promise<DesktopHostUnlisten> {
  const win = getDesktopHostBridge()?.window;
  if (win?.onResized) {
    return Promise.resolve(win.onResized(listener));
  }
  return tauriWindow.getCurrentWindow().onResized(() => listener());
}

export function onDesktopWindowFocusChanged(
  listener: (focused: boolean) => void,
): Promise<DesktopHostUnlisten> {
  const win = getDesktopHostBridge()?.window;
  if (win?.onFocusChanged) {
    return Promise.resolve(win.onFocusChanged(listener));
  }
  return tauriWindow.getCurrentWindow().onFocusChanged(ev => listener(ev.payload));
}

export async function subscribeDesktopFileDrop(
  handler: (payload: DesktopFileDropPayload) => void,
): Promise<{
  unlisten: DesktopHostUnlisten;
  getScaleFactor: () => Promise<number>;
}> {
  const win = getDesktopHostBridge()?.window;
  if (win?.onDragDropEvent) {
    const unlisten = await Promise.resolve(win.onDragDropEvent(handler));
    return {
      unlisten,
      getScaleFactor: async () =>
        win.scaleFactor ? win.scaleFactor() : (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1),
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
