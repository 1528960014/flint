import { getDesktopHostBridge, isTauriDesktopHost } from './runtime';

type TauriClipboardModule = typeof import('@tauri-apps/plugin-clipboard-manager');
let tauriClipboardPromise: Promise<TauriClipboardModule> | null = null;

function loadTauriClipboard(): Promise<TauriClipboardModule> {
  if (!tauriClipboardPromise) {
    tauriClipboardPromise = import('@tauri-apps/plugin-clipboard-manager');
  }
  return tauriClipboardPromise;
}

export function hasDesktopNativeClipboard(): boolean {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return (
      typeof bridge.clipboard?.readText === 'function'
      || typeof bridge.clipboard?.writeText === 'function'
      || typeof bridge.clipboard?.paste === 'function'
    );
  }
  return isTauriDesktopHost();
}

export function hasDesktopClipboardPaste(): boolean {
  const bridge = getDesktopHostBridge();
  return typeof bridge?.clipboard?.paste === 'function';
}

export async function readDesktopClipboardText(): Promise<string> {
  const bridge = getDesktopHostBridge();
  if (bridge?.clipboard?.readText) {
    return bridge.clipboard.readText();
  }
  const tauriClipboard = await loadTauriClipboard();
  return tauriClipboard.readText();
}

export async function writeDesktopClipboardText(text: string): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge?.clipboard?.writeText) {
    return bridge.clipboard.writeText(text);
  }
  const tauriClipboard = await loadTauriClipboard();
  return tauriClipboard.writeText(text);
}

/**
 * Trigger the desktop host's native paste command (Chromium `webContents.paste()`).
 * Returns `false` when the host does not expose native paste so callers fall back.
 */
export async function pasteDesktopClipboard(): Promise<boolean> {
  const bridge = getDesktopHostBridge();
  if (!bridge?.clipboard?.paste) {
    return false;
  }
  return Boolean(await bridge.clipboard.paste());
}
