import * as tauriPath from '@tauri-apps/api/path';
import { getDesktopHostBridge } from './runtime';

export function getHomeDir(): Promise<string> {
  const bridge = getDesktopHostBridge();
  if (bridge?.path) {
    return bridge.path.homeDir();
  }
  return tauriPath.homeDir();
}

export function getDownloadDir(): Promise<string> {
  const bridge = getDesktopHostBridge();
  if (bridge?.path) {
    return bridge.path.downloadDir();
  }
  return tauriPath.downloadDir();
}

export function getAppDataDir(): Promise<string> {
  const bridge = getDesktopHostBridge();
  if (bridge?.path?.appDataDir) {
    return bridge.path.appDataDir();
  }
  return tauriPath.appDataDir();
}

export function joinDesktopPath(...paths: string[]): Promise<string> {
  const bridge = getDesktopHostBridge();
  if (bridge?.path) {
    return bridge.path.join(...paths);
  }
  return tauriPath.join(...paths);
}
