import * as tauriOpener from '@tauri-apps/plugin-opener';
import { getDesktopHostBridge, isTauriDesktopHost } from './runtime';

const WEB_ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

export function openDesktopExternalUrl(url: string): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge?.opener) {
    return bridge.opener.openUrl(url);
  }
  return tauriOpener.openUrl(url);
}

export async function openExternalUrl(url: string): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge?.opener) {
    await bridge.opener.openUrl(url);
    return;
  }

  if (isTauriDesktopHost()) {
    await tauriOpener.openUrl(url);
    return;
  }

  const protocol = new URL(url).protocol;
  if (!WEB_ALLOWED_PROTOCOLS.has(protocol) || typeof window === 'undefined') {
    throw new Error('This URL cannot be opened in the web client');
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}
