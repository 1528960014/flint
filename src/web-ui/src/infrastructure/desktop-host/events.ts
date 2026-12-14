import { getDesktopHostBridge } from './runtime';
import type { DesktopHostUnlisten } from './types';

type TauriEventModule = typeof import('@tauri-apps/api/event');
let tauriEventPromise: Promise<TauriEventModule> | null = null;

function loadTauriEvent(): Promise<TauriEventModule> {
  if (!tauriEventPromise) {
    tauriEventPromise = import('@tauri-apps/api/event');
  }
  return tauriEventPromise;
}

/**
 * Subscribe to a controller-local desktop host event.
 *
 * Unlike raw Tauri `listen`, callbacks receive the unwrapped `payload` directly
 * across both Electron (`window.__FLINT_DESKTOP_HOST__.transport.listen`) and
 * Tauri (`@tauri-apps/api/event`).
 */
export async function listenDesktopEvent<T = unknown>(
  event: string,
  handler: (payload: T) => void,
): Promise<DesktopHostUnlisten> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return bridge.transport.listen(event, payload => handler(payload as T));
  }
  const tauriEvent = await loadTauriEvent();
  return tauriEvent.listen<T>(event, ev => handler(ev.payload));
}

export async function emitDesktopEvent(event: string, payload?: unknown): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    if (bridge.transport.emit) {
      return bridge.transport.emit(event, payload);
    }
    return;
  }
  const tauriEvent = await loadTauriEvent();
  return payload !== undefined ? tauriEvent.emit(event, payload) : tauriEvent.emit(event);
}

export async function emitDesktopEventTo(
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
    return;
  }
  const tauriEvent = await loadTauriEvent();
  return payload !== undefined
    ? tauriEvent.emitTo(target, event, payload)
    : tauriEvent.emitTo(target, event);
}
