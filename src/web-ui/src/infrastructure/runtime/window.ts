import { getDesktopHostBridge, getDesktopWindowController } from '@/infrastructure/desktop-host';
import { isTauriRuntime, isWindowsDesktopRuntime, supportsNativeWindowDragging } from './environment';

/** Window chrome always belongs to the controller, including Peer Device Mode. */
export async function startNativeWindowDragging(): Promise<void> {
  if (!supportsNativeWindowDragging()) return;

  const electronBridge = getDesktopHostBridge();
  if (electronBridge && !electronBridge.window?.startDragging) {
    // Electron handles frameless titlebar dragging natively via CSS
    // `-webkit-app-region: drag` unless the host bridge explicitly provides
    // programmatic `startDragging`. Never fall through to Tauri window APIs.
    return;
  }

  if (!electronBridge && !isTauriRuntime()) return;

  const appWindow = getDesktopWindowController();
  // Read native state at the gesture boundary; React's resize sync is debounced.
  const [isMaximized, isFullscreen] = await Promise.all([
    appWindow.isMaximized(),
    appWindow.isFullscreen(),
  ]);
  // Windows caption dragging restores maximized windows and follows the pointer.
  if (isFullscreen || (isMaximized && !isWindowsDesktopRuntime())) return;

  await appWindow.startDragging();
}
