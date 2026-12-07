import * as tauriClipboard from '@tauri-apps/plugin-clipboard-manager';
import { getDesktopHostBridge } from './runtime';

export function hasDesktopNativeClipboard(): boolean {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return typeof bridge.clipboard?.readText === 'function' || typeof bridge.clipboard?.writeText === 'function';
  }
  return typeof window !== 'undefined' && '__TAURI__' in window;
}

export function readDesktopClipboardText(): Promise<string> {
  const bridge = getDesktopHostBridge();
  if (bridge?.clipboard?.readText) {
    return bridge.clipboard.readText();
  }
  return tauriClipboard.readText();
}

export function writeDesktopClipboardText(text: string): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge?.clipboard?.writeText) {
    return bridge.clipboard.writeText(text);
  }
  return tauriClipboard.writeText(text);
}
