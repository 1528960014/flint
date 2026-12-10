import * as tauriFs from '@tauri-apps/plugin-fs';
import { getDesktopHostBridge, isTauriDesktopHost } from './runtime';
import type { DesktopFsDirEntry, DesktopHostUnlisten } from './types';

// An optional preload capability; older Electron shells use the recovery scan.
declare module './types' {
  interface DesktopHostFs {
    watchThemes?(listener: (kind: 'changed' | 'invalidated') => void): Promise<DesktopHostUnlisten>;
  }
}

const APP_DATA_OPTIONS = { baseDir: tauriFs.BaseDirectory.AppData };

export interface DesktopAppDataStat {
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
  size: number;
  mtimeMs: number | undefined;
}

async function resolveElectronAppDataPath(
  bridge: NonNullable<ReturnType<typeof getDesktopHostBridge>>,
  relativePath: string,
): Promise<string> {
  if (!bridge.path?.appDataDir || typeof bridge.path.join !== 'function') {
    throw new Error('Desktop host AppData path API is unavailable');
  }
  const appData = await bridge.path.appDataDir();
  const segments = relativePath.split('/').filter(Boolean);
  return segments.length > 0 ? bridge.path.join(appData, ...segments) : appData;
}

export function hasDesktopAppDataReadDir(): boolean {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return Boolean(bridge.fs?.readDir);
  }
  return isTauriDesktopHost();
}

export function hasDesktopAppDataFullFs(): boolean {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    return Boolean(
      bridge.fs?.readDir &&
      bridge.fs?.readFile &&
      bridge.path?.appDataDir &&
      typeof bridge.path.join === 'function',
    );
  }
  return isTauriDesktopHost();
}

export async function ensureDesktopAppDataDir(relativeDir: string): Promise<void> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    const targetDir = await resolveElectronAppDataPath(bridge, relativeDir);
    if (bridge.fs?.exists && bridge.fs?.mkdir && !(await bridge.fs.exists(targetDir))) {
      await bridge.fs.mkdir(targetDir, { recursive: true });
    }
    return;
  }
  if (!(await tauriFs.exists(relativeDir, APP_DATA_OPTIONS))) {
    await tauriFs.mkdir(relativeDir, { ...APP_DATA_OPTIONS, recursive: true });
  }
}

export async function lstatDesktopAppData(
  relativePath: string,
): Promise<DesktopAppDataStat | null> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    // Electron preload returns file size/mtime directly in readDir entries.
    return null;
  }
  const info = await tauriFs.lstat(relativePath, APP_DATA_OPTIONS);
  return {
    isFile: info.isFile,
    isDirectory: info.isDirectory,
    isSymlink: info.isSymlink,
    size: info.size,
    mtimeMs: info.mtime?.getTime(),
  };
}

export async function readDesktopAppDataDir(
  relativeDir: string,
): Promise<DesktopFsDirEntry[]> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    if (!bridge.fs?.readDir) {
      throw new Error('Desktop host readDir API is unavailable');
    }
    const targetDir = await resolveElectronAppDataPath(bridge, relativeDir);
    return bridge.fs.readDir(targetDir);
  }
  const entries = await tauriFs.readDir(relativeDir, APP_DATA_OPTIONS);
  return entries.map(entry => ({
    name: entry.name,
    isFile: entry.isFile,
    isDirectory: entry.isDirectory,
    isSymlink: entry.isSymlink,
  }));
}

export async function readDesktopAppDataFile(
  relativePath: string,
  options?: { expectedSize?: number },
): Promise<Uint8Array> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    if (!bridge.fs?.readFile) {
      throw new Error('Desktop host readFile API is unavailable');
    }
    const fullPath = await resolveElectronAppDataPath(bridge, relativePath);
    return bridge.fs.readFile(fullPath);
  }
  if (options?.expectedSize !== undefined) {
    const expectedSize = options.expectedSize;
    const file = await tauriFs.open(relativePath, { ...APP_DATA_OPTIONS, read: true });
    const buffer = new Uint8Array(expectedSize + 1);
    let offset = 0;
    try {
      while (offset < buffer.length) {
        const read = await file.read(buffer.subarray(offset));
        if (!read) break;
        offset += read;
      }
    } finally {
      await file.close();
    }
    if (offset !== expectedSize) {
      throw new Error('Themes file changed while it was being read');
    }
    return buffer.subarray(0, offset);
  }
  return tauriFs.readFile(relativePath, APP_DATA_OPTIONS);
}

/**
 * Subscribe to native AppData directory changes when supported by the host.
 * Electron deliberately exposes only the fixed themes root, never a path watcher.
 */
export async function watchDesktopAppDataDir(
  relativeDir: string,
  onChange: () => void,
  options?: { delayMs?: number; onInvalidated?: () => void },
): Promise<DesktopHostUnlisten | null> {
  const bridge = getDesktopHostBridge();
  if (bridge) {
    if (relativeDir !== 'themes' || !bridge.fs?.watchThemes) return null;
    return bridge.fs.watchThemes(kind => {
      if (kind === 'changed') onChange();
      else options?.onInvalidated?.();
    });
  }
  // Attach before the first scan so a change during startup cannot be lost.
  await ensureDesktopAppDataDir(relativeDir);
  return tauriFs.watch(
    relativeDir,
    event => {
      if (typeof event.type === 'object' && 'access' in event.type) return;
      if (
        typeof event.type === 'object' &&
        'modify' in event.type &&
        event.type.modify.kind === 'metadata' &&
        event.type.modify.mode === 'access-time'
      ) {
        return;
      }
      onChange();
    },
    { ...APP_DATA_OPTIONS, delayMs: options?.delayMs ?? 250 },
  );
}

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
