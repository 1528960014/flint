import type { FlintDesktopHostBridge, FlintDesktopHostKind } from './types';

function readGlobalDesktopHostBridge(): FlintDesktopHostBridge | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  const bridge = window.__FLINT_DESKTOP_HOST__;
  if (
    bridge &&
    bridge.host === 'electron' &&
    typeof bridge.transport?.invoke === 'function' &&
    typeof bridge.transport?.listen === 'function'
  ) {
    return bridge;
  }
  return undefined;
}

export function getDesktopHostBridge(): FlintDesktopHostBridge | undefined {
  return readGlobalDesktopHostBridge();
}

export function isElectronDesktopHost(): boolean {
  return readGlobalDesktopHostBridge() !== undefined;
}

export function isTauriDesktopHost(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__;
  return typeof internals?.invoke === 'function';
}

export function getDesktopHostKind(): FlintDesktopHostKind {
  if (isElectronDesktopHost()) {
    return 'electron';
  }
  if (isTauriDesktopHost()) {
    return 'tauri';
  }
  return 'web';
}

export function isDesktopHostRuntime(): boolean {
  return getDesktopHostKind() !== 'web';
}
