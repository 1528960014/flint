import * as tauriFs from '@tauri-apps/plugin-fs';
import { getDesktopHostBridge } from './runtime';

export function writeDesktopFile(path: string, data: Uint8Array): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge?.fs?.writeFile) {
    return bridge.fs.writeFile(path, data);
  }
  return tauriFs.writeFile(path, data);
}

export function writeDesktopTextFile(path: string, content: string): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge?.fs?.writeTextFile) {
    return bridge.fs.writeTextFile(path, content);
  }
  const encoded = new TextEncoder().encode(content);
  if (bridge?.fs?.writeFile) {
    return bridge.fs.writeFile(path, encoded);
  }
  return tauriFs.writeFile(path, encoded);
}

export function readDesktopFile(path: string): Promise<Uint8Array> {
  const bridge = getDesktopHostBridge();
  if (bridge?.fs?.readFile) {
    return bridge.fs.readFile(path);
  }
  return tauriFs.readFile(path);
}

export function desktopPathExists(path: string): Promise<boolean> {
  const bridge = getDesktopHostBridge();
  if (bridge?.fs?.exists) {
    return bridge.fs.exists(path);
  }
  return tauriFs.exists(path);
}

export function mkdirDesktopPath(
  path: string,
  options?: { recursive?: boolean },
): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge?.fs?.mkdir) {
    return bridge.fs.mkdir(path, options);
  }
  return tauriFs.mkdir(path, options);
}
