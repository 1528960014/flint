import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const USER_DATA_FILE_MARKERS = [
  'app.json',
  'workspace_data.json',
  'flint_super_agent.db',
  'MEMORY.md',
] as const;

export const USER_DATA_DIR_MARKERS = [
  'personal_assistant',
  'electron-userdata',
  'kernel_sessions',
] as const;

export const APP_OWNED_SKIP_DIRS = [
  'resources',
  'locales',
  'swiftshader',
  'node_modules',
  '.git',
] as const;

export const DEFAULT_MAX_SCAN_DEPTH = 4;

export type InstallDirGuardResult =
  | { blocked: false }
  | {
      blocked: true;
      reason: 'data-root-inside-install-dir' | 'user-data-marker';
      installDir: string;
      matchedPath: string;
      sourceRoot?: string;
    };

export interface DetectUserDataOptions {
  env?: NodeJS.ProcessEnv;
  dataRoots?: readonly string[];
  maxDepth?: number;
  platform?: NodeJS.Platform;
}

const FILE_MARKER_SET_LOWER = new Set(USER_DATA_FILE_MARKERS.map(name => name.toLowerCase()));
const DIR_MARKER_SET_LOWER = new Set(USER_DATA_DIR_MARKERS.map(name => name.toLowerCase()));
const SKIP_DIR_SET_LOWER = new Set(APP_OWNED_SKIP_DIRS.map(name => name.toLowerCase()));

function safeRealpathSync(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function isDirectoryPath(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function pathModuleFor(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

function normalizeForComparison(targetPath: string, platform: NodeJS.Platform): string {
  const resolved = pathModuleFor(platform).resolve(targetPath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function resolveFlintDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathMod = pathModuleFor(platform);
  for (const key of ['FLINT_DATA_DIR', 'OPENBITFUN_USER_ROOT'] as const) {
    const custom = env[key]?.trim();
    if (custom) {
      return custom;
    }
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || pathMod.join(env.USERPROFILE?.trim() || os.homedir(), 'AppData', 'Roaming');
    return pathMod.join(appData, 'flint');
  }
  if (platform === 'darwin') {
    return pathMod.join(env.HOME?.trim() || os.homedir(), 'Library', 'Application Support', 'flint');
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || pathMod.join(env.HOME?.trim() || os.homedir(), '.config');
  return pathMod.join(xdgConfig, 'flint');
}

export function resolveFlintProductHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathMod = pathModuleFor(platform);
  for (const key of ['FLINT_HOME_DIR', 'OPENBITFUN_HOME', 'OPENBITFUN_E2E_HOME'] as const) {
    const custom = env[key]?.trim();
    if (custom) {
      return custom;
    }
  }
  const home = (platform === 'win32' ? env.USERPROFILE?.trim() : env.HOME?.trim()) || os.homedir();
  return pathMod.join(home, '.flint');
}

export function isPathInsideOrEqual(
  candidatePath: string,
  containerDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathMod = pathModuleFor(platform);
  const normalizedCandidate = normalizeForComparison(candidatePath, platform);
  const normalizedContainer = normalizeForComparison(containerDir, platform);
  if (normalizedCandidate === normalizedContainer) {
    return true;
  }
  const rel = pathMod.relative(normalizedContainer, normalizedCandidate);
  return rel.length > 0 && !rel.startsWith('..') && !pathMod.isAbsolute(rel);
}

function scanDirectoryForMarkers(dir: string, remainingDepth: number): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  const subdirs: string[] = [];

  for (const entry of entries) {
    const nameLower = entry.name.toLowerCase();
    const fullPath = path.join(dir, entry.name);

    if (entry.isFile()) {
      if (FILE_MARKER_SET_LOWER.has(nameLower)) {
        return fullPath;
      }
      continue;
    }

    const isDir = entry.isDirectory() || (entry.isSymbolicLink() && isDirectoryPath(fullPath));
    if (!isDir) {
      if (entry.isSymbolicLink() && FILE_MARKER_SET_LOWER.has(nameLower)) {
        return fullPath;
      }
      continue;
    }

    if (DIR_MARKER_SET_LOWER.has(nameLower)) {
      return fullPath;
    }

    if (!SKIP_DIR_SET_LOWER.has(nameLower)) {
      subdirs.push(fullPath);
    }
  }

  if (remainingDepth <= 0) {
    return null;
  }

  for (const subdir of subdirs) {
    const hit = scanDirectoryForMarkers(subdir, remainingDepth - 1);
    if (hit) {
      return hit;
    }
  }

  return null;
}

/**
 * Checks whether an installation directory contains Flint user data (either
 * directly or via a Junction/Symlink from `%APPDATA%\flint` / `~/.flint`),
 * mirroring `src/apps/electron/nsis/installer.nsh`.
 */
export function detectUserDataInsideInstallDir(
  installDir: string,
  options: DetectUserDataOptions = {},
): InstallDirGuardResult {
  const trimmed = installDir.trim();
  if (!trimmed || !isDirectoryPath(trimmed)) {
    return { blocked: false };
  }

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_SCAN_DEPTH;
  const canonicalInstallDir = safeRealpathSync(trimmed) ?? path.resolve(trimmed);

  // Never scan a bare filesystem/drive root (e.g. `E:\` or `/`).
  if (path.dirname(canonicalInstallDir) === canonicalInstallDir) {
    return { blocked: false };
  }

  const dataRoots = options.dataRoots ?? [
    resolveFlintDataDir(env, platform),
    resolveFlintProductHomeDir(env, platform),
  ];

  for (const root of dataRoots) {
    if (!root) continue;
    const realRoot = safeRealpathSync(root);
    if (realRoot && isPathInsideOrEqual(realRoot, canonicalInstallDir, platform)) {
      return {
        blocked: true,
        reason: 'data-root-inside-install-dir',
        installDir: canonicalInstallDir,
        matchedPath: realRoot,
        sourceRoot: root,
      };
    }
  }

  const markerHit = scanDirectoryForMarkers(canonicalInstallDir, maxDepth);
  if (markerHit) {
    return {
      blocked: true,
      reason: 'user-data-marker',
      installDir: canonicalInstallDir,
      matchedPath: markerHit,
    };
  }

  return { blocked: false };
}

export function formatInstallDirGuardBlockDialog(
  hit: Extract<InstallDirGuardResult, { blocked: true }>,
  locale: string = 'zh-CN',
): { title: string; message: string; detail: string } {
  const isZh = locale.toLowerCase().startsWith('zh');
  if (isZh) {
    const sourceLine = hit.sourceRoot ? `\n数据入口：${hit.sourceRoot}` : '';
    return {
      title: 'Flint 更新保护',
      message: '检测到安装目录内存在 Flint 用户数据，已中止本次更新以防数据丢失',
      detail:
        `安装目录：${hit.installDir}\n` +
        `发现数据：${hit.matchedPath}${sourceLine}\n\n` +
        'NSIS 覆盖更新会清空整个程序安装目录。请先将用户数据移动到安装目录之外的平级目录（例如 E:\\FlintData），并更新对应目录联接（Junction）后，再重试更新。',
    };
  }

  const sourceLine = hit.sourceRoot ? `\nData link: ${hit.sourceRoot}` : '';
  return {
    title: 'Flint Update Protection',
    message: 'Update aborted: Flint user data was detected inside the installation directory',
    detail:
      `Install directory: ${hit.installDir}\n` +
      `Detected data: ${hit.matchedPath}${sourceLine}\n\n` +
      'NSIS upgrades wipe the entire installation folder before extracting the new release. Move your user data to a sibling folder outside the install directory (e.g. E:\\FlintData) and update any Junctions before retrying.',
  };
}
