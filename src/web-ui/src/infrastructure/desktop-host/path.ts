import { getDesktopHostBridge } from './runtime';

type TauriPathModule = typeof import('@tauri-apps/api/path');
let tauriPathPromise: Promise<TauriPathModule> | null = null;

function loadTauriPath(): Promise<TauriPathModule> {
  if (!tauriPathPromise) {
    tauriPathPromise = import('@tauri-apps/api/path');
  }
  return tauriPathPromise;
}

export async function getHomeDir(): Promise<string> {
  const bridge = getDesktopHostBridge();
  if (bridge?.path) {
    return bridge.path.homeDir();
  }
  const tauriPath = await loadTauriPath();
  return tauriPath.homeDir();
}

export async function getDownloadDir(): Promise<string> {
  const bridge = getDesktopHostBridge();
  if (bridge?.path) {
    return bridge.path.downloadDir();
  }
  const tauriPath = await loadTauriPath();
  return tauriPath.downloadDir();
}

export async function getAppDataDir(): Promise<string> {
  const bridge = getDesktopHostBridge();
  if (bridge?.path?.appDataDir) {
    return bridge.path.appDataDir();
  }
  const tauriPath = await loadTauriPath();
  return tauriPath.appDataDir();
}

export async function joinDesktopPath(...paths: string[]): Promise<string> {
  const bridge = getDesktopHostBridge();
  if (bridge?.path) {
    return bridge.path.join(...paths);
  }
  const tauriPath = await loadTauriPath();
  return tauriPath.join(...paths);
}
