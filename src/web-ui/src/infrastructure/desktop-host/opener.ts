import { getDesktopHostBridge, isTauriDesktopHost } from './runtime';

type TauriOpenerModule = typeof import('@tauri-apps/plugin-opener');
let tauriOpenerPromise: Promise<TauriOpenerModule> | null = null;

function loadTauriOpener(): Promise<TauriOpenerModule> {
  if (!tauriOpenerPromise) {
    tauriOpenerPromise = import('@tauri-apps/plugin-opener');
  }
  return tauriOpenerPromise;
}

const WEB_ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

export async function openDesktopExternalUrl(url: string): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge?.opener) {
    return bridge.opener.openUrl(url);
  }
  const tauriOpener = await loadTauriOpener();
  return tauriOpener.openUrl(url);
}

export async function openExternalUrl(url: string): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge?.opener) {
    await bridge.opener.openUrl(url);
    return;
  }

  if (isTauriDesktopHost()) {
    const tauriOpener = await loadTauriOpener();
    await tauriOpener.openUrl(url);
    return;
  }

  const protocol = new URL(url).protocol;
  if (!WEB_ALLOWED_PROTOCOLS.has(protocol) || typeof window === 'undefined') {
    throw new Error('This URL cannot be opened in the web client');
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}
