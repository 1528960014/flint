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
    return typeof bridge.clipboard?.readText === 'function' || typeof bridge.clipboard?.writeText === 'function';
  }
  return isTauriDesktopHost();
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
