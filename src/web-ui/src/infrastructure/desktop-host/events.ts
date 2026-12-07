import * as tauriEvent from '@tauri-apps/api/event';
import { getDesktopHostBridge } from './runtime';
import type { DesktopHostUnlisten } from './types';

/**
 * Subscribe to a controller-local desktop host event.
 *
 * Unlike raw Tauri `listen`, callbacks receive the unwrapped `payload` directly
 * across both Electron (`window.__FLINT_DESKTOP_HOST__.transport.listen`) and
 * Tauri (`@tauri-apps/api/event`).
 */
export function listenDesktopEvent<T = unknown>(
  event: string,
  handler: (payload: T) => void,
): Promise<DesktopHostUnlisten> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return Promise.resolve(
      bridge.transport.listen(event, payload => handler(payload as T)),
    );
  }
  return tauriEvent.listen<T>(event, ev => handler(ev.payload));
}

export function emitDesktopEvent(event: string, payload?: unknown): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    if (bridge.transport.emit) {
      return bridge.transport.emit(event, payload);
    }
    return Promise.resolve();
  }
  return payload !== undefined ? tauriEvent.emit(event, payload) : tauriEvent.emit(event);
}

export function emitDesktopEventTo(
  target: string,
  event: string,
  payload?: unknown,
): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    if (bridge.transport.emitTo) {
      return bridge.transport.emitTo(target, event, payload);
    }
    if (bridge.transport.emit) {
      return bridge.transport.emit(event, payload);
    }
    return Promise.resolve();
  }
  return payload !== undefined
    ? tauriEvent.emitTo(target, event, payload)
    : tauriEvent.emitTo(target, event);
}
