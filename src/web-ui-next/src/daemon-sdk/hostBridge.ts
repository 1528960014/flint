import { DaemonSdkError, type DesktopHostBridge } from './types/common';

interface WindowWithDesktopHost {
  __FLINT_DESKTOP_HOST__?: DesktopHostBridge;
}

let bridgeOverrideForTests: DesktopHostBridge | null | undefined = undefined;

export function setDesktopHostBridgeOverrideForTests(
  override: DesktopHostBridge | null | undefined,
): void {
  bridgeOverrideForTests = override;
}

export function getDesktopHostBridge(): DesktopHostBridge | null {
  if (bridgeOverrideForTests !== undefined) {
    return bridgeOverrideForTests;
  }
  if (typeof window === 'undefined') {
    return null;
  }
  const candidate = (window as unknown as WindowWithDesktopHost).__FLINT_DESKTOP_HOST__;
  if (candidate && typeof candidate === 'object' && candidate.host === 'electron') {
    return candidate;
  }
  return null;
}

export function hasDesktopHostBridge(): boolean {
  return getDesktopHostBridge() !== null;
}

/** The desktop-card preload also advertises native controls, but is not the main window. */
export function getMainWindowBridge(): DesktopHostBridge | null {
  const host = getDesktopHostBridge();
  return host?.window?.label === 'main' && host.window.supportsNativeControls ? host : null;
}

export function requireDesktopHostBridge(command = 'host'): DesktopHostBridge {
  const bridge = getDesktopHostBridge();
  if (!bridge) {
    throw new DaemonSdkError({
      kind: 'DISCONNECTED',
      command,
      message: 'Electron desktop host bridge (__FLINT_DESKTOP_HOST__) is unavailable',
    });
  }
  return bridge;
}
