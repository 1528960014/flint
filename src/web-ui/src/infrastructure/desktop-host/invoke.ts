import * as tauriCore from '@tauri-apps/api/core';
import { getDesktopHostBridge } from './runtime';

/**
 * Invoke a controller-local desktop command directly on this installation's
 * native host (bypassing any active Peer Device transport).
 */
export function invokeDesktopHost<T = unknown>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return bridge.transport.invoke<T>(command, args);
  }
  return tauriCore.invoke<T>(command, args);
}
