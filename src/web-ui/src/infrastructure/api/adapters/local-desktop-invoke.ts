import { getDesktopHostBridge } from '@/infrastructure/desktop-host/runtime';

type TauriCoreModule = typeof import('@tauri-apps/api/core');
let tauriCorePromise: Promise<TauriCoreModule> | null = null;

function loadTauriCore(): Promise<TauriCoreModule> {
  if (!tauriCorePromise) {
    tauriCorePromise = import('@tauri-apps/api/core');
  }
  return tauriCorePromise;
}

/**
 * Invoke a controller-local desktop command directly on this installation's
 * native host (bypassing any active Peer Device transport).
 */
export async function invokeDesktopHost<T = unknown>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return bridge.transport.invoke<T>(command, args);
  }
  const tauriCore = await loadTauriCore();
  return tauriCore.invoke<T>(command, args);
}
