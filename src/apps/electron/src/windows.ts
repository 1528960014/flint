import {
  BrowserWindow,
  protocol,
  screen,
  shell,
  type BrowserWindowConstructorOptions,
} from 'electron';
import {
  MIGRATION_FRAME_PATHNAME,
  MIGRATION_HOST_PATHNAME,
  buildBlankMigrationFramePage,
  buildMigrationHostPage,
  migrationPageResponse,
} from './sparkIdbMigration.ts';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  IPC_CHANNELS,
  type AuxiliaryWindowKind,
  type HostEventEnvelope,
  type OpenAuxiliaryWindowPayload,
  type WindowCorner,
  type WindowSummaryPayload,
} from './protocol.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const MAIN_WINDOW_LABEL = 'main';
export const SPARK_PIP_WINDOW_LABEL = 'spark-pip';
export const DESKTOP_CARD_WINDOW_PREFIX = 'desktop-card-';
export const FLINT_APP_SCHEME = 'flint';
export const FLINT_APP_ORIGIN = `${FLINT_APP_SCHEME}://app`;
export const SPARK_SCHEME = 'spark';
export const FLINT_PREVIEW_SCHEME = 'flint-preview';
export const AUXILIARY_WINDOW_SHOW_FALLBACK_MS = 1_500;

export interface AuxiliaryRevealWindowLike {
  once(event: 'ready-to-show' | 'closed', listener: () => void): unknown;
  isDestroyed(): boolean;
  isVisible(): boolean;
  show(): void;
  focus(): void;
}

/**
 * Reveals an auxiliary BrowserWindow on `ready-to-show` with a bounded fallback
 * timer so delayed Chromium compositing never leaves auxiliary windows invisible.
 */
export function attachAuxiliaryWindowReveal(
  win: AuxiliaryRevealWindowLike,
  options?: {
    beforeShow?: () => void;
    focus?: boolean;
    fallbackMs?: number;
  },
): () => void {
  let revealed = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const clearFallbackTimer = (): void => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const reveal = (): void => {
    if (revealed) return;
    revealed = true;
    clearFallbackTimer();
    if (win.isDestroyed()) return;
    options?.beforeShow?.();
    if (!win.isVisible()) {
      win.show();
    }
    if (options?.focus !== false) {
      win.focus();
    }
  };

  win.once('ready-to-show', reveal);
  win.once('closed', () => {
    revealed = true;
    clearFallbackTimer();
  });

  const fallbackMs = options?.fallbackMs ?? AUXILIARY_WINDOW_SHOW_FALLBACK_MS;
  if (fallbackMs > 0) {
    fallbackTimer = setTimeout(reveal, fallbackMs);
    fallbackTimer.unref?.();
  }

  return clearFallbackTimer;
}

export type UiTrack = 'legacy' | 'next';

let flintProtocolsRegistered = false;

const cachedAppIconPaths = new Map<NodeJS.Platform, string | undefined>();
const cachedDistIndexPaths = new Map<UiTrack, string>();
let cachedSharedSparkUiDir: string | null | undefined = undefined;

const ALLOWED_WINDOW_URL_PROTOCOLS = new Set([
  'http:',
  'https:',
  'spark:',
  'flint:',
  'flint-preview:',
]);
const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);
const ALLOWED_EXTERNAL_NAVIGATE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

const SPARK_PRIVATE_FILES = new Set([
  '/data.db',
  '/storage.json',
  '/meta.json',
  '/spark.json',
  '/.customization.json',
  '/package.json',
]);

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
};

const PIP_DEFAULT_WIDTH = 440;
const PIP_DEFAULT_HEIGHT = 270;
const PIP_MIN_WIDTH = 280;
const PIP_MAX_WIDTH = 960;
const PIP_MIN_HEIGHT = 180;
const PIP_MAX_HEIGHT = 640;
const CORNER_MARGIN_PX = 24;
export const DISPLAY_FRAME_INTERVAL_MIN_MS = 4;
export const DISPLAY_FRAME_INTERVAL_MAX_MS = 16;

/**
 * Converts a display refresh rate (Hz) into a frame interval in milliseconds,
 * clamped to `[4, 16]` ms (240Hz+ -> 4ms, 165Hz -> 6ms, 144Hz -> 6ms,
 * 120Hz -> 8ms, 60Hz or missing/invalid -> 16ms).
 */
export function resolveDisplayFrameIntervalMs(displayFrequencyHz?: number): number {
  if (typeof displayFrequencyHz !== 'number' || !Number.isFinite(displayFrequencyHz) || displayFrequencyHz <= 0) {
    return DISPLAY_FRAME_INTERVAL_MAX_MS;
  }
  const rawMs = Math.floor(1000 / displayFrequencyHz);
  return clamp(rawMs, DISPLAY_FRAME_INTERVAL_MIN_MS, DISPLAY_FRAME_INTERVAL_MAX_MS);
}

export function resolveWindowFrameIntervalMs(
  win: Pick<BrowserWindow, 'getBounds' | 'isDestroyed'>,
): number {
  try {
    if (!win.isDestroyed()) {
      const display = screen.getDisplayMatching(win.getBounds());
      return resolveDisplayFrameIntervalMs(display?.displayFrequency);
    }
  } catch {
    // Fall back to 60Hz cadence if display lookup fails.
  }
  return DISPLAY_FRAME_INTERVAL_MAX_MS;
}

type WindowRole = 'main' | 'desktop-card' | 'spark-pip' | 'preview' | 'external' | 'auxiliary';

function auxiliaryRole(label: string, kind: AuxiliaryWindowKind, url?: string): Exclude<WindowRole, 'main'> {
  if (kind === 'spark-pip' || label === SPARK_PIP_WINDOW_LABEL || url?.startsWith('spark:')) return 'spark-pip';
  if (url?.startsWith('flint-preview:')) return 'preview';
  // Only a shell-created card loading our renderer (not a supplied document)
  // gets card capabilities. All other auxiliary documents are display-only.
  if (!url && kind === 'desktop-card' && label.startsWith(DESKTOP_CARD_WINDOW_PREFIX)) return 'desktop-card';
  return url && !isInternalWindowUrl(url) ? 'external' : 'auxiliary';
}

const CARD_COMMANDS = new Set([
  'desktop_card_get', 'desktop_card_set_visible', 'desktop_card_delete', 'desktop_card_refresh',
  'desktop_card_set_checklist_item', 'desktop_card_set_always_on_top',
]);
const CARD_CHANNELS = new Set<string>([
  IPC_CHANNELS.LOG_FORWARD, IPC_CHANNELS.DIAGNOSTICS_APPEND_EVENTS,
  IPC_CHANNELS.OPENER_OPEN_URL, IPC_CHANNELS.WINDOW_START_DRAGGING,
  IPC_CHANNELS.WINDOW_START_RESIZE_DRAGGING, IPC_CHANNELS.WINDOW_STOP_DRAGGING,
]);

interface ManagedWindowEntry {
  label: string;
  kind: 'main' | AuxiliaryWindowKind;
  window: BrowserWindow;
  role: WindowRole;
  isDecorated: boolean;
  cancelPipNavigation?: () => void;
}

export type DaemonInvokeFn = <T = unknown>(
  command: string,
  params?: Record<string, unknown>,
) => Promise<T>;

export interface ProtocolHandlerOptions {
  daemonInvoke?: DaemonInvokeFn;
  sparksRoot?: string;
  sharedSparkUiDir?: string;
  distIndexPath?: string;
  allowWorkbenchRevision?: boolean;
  uiTrack?: UiTrack;
  env?: NodeJS.ProcessEnv;
}

export function resetWindowCachesForTests(): void {
  cachedAppIconPaths.clear();
  cachedDistIndexPaths.clear();
  cachedSharedSparkUiDir = undefined;
}

/**
 * Resolves the active renderer UI track (`legacy` vs `next`):
 * 1. Explicit CLI flags (`--ui-next` / `--ui-legacy`)
 * 2. Environment variable (`FLINT_UI_NEXT=1` / `FLINT_UI_NEXT=0`)
 * 3. Persisted preference file (`<FLINT_DATA_DIR>/config/ui-track.json`)
 * 4. Default `'legacy'` during Wave 1–3
 */
export function resolveUiTrack(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  dataDir: string = resolveFlintDataDir(env),
): UiTrack {
  if (argv.includes('--ui-next')) return 'next';
  if (argv.includes('--ui-legacy')) return 'legacy';

  const envVal = env.FLINT_UI_NEXT?.trim().toLowerCase();
  if (envVal === '1' || envVal === 'true' || envVal === 'next') return 'next';
  if (envVal === '0' || envVal === 'false' || envVal === 'legacy') return 'legacy';

  try {
    const prefPath = path.join(dataDir, 'config', 'ui-track.json');
    if (fs.existsSync(prefPath)) {
      const parsed = JSON.parse(fs.readFileSync(prefPath, 'utf8')) as { track?: unknown } | null;
      if (parsed?.track === 'next') return 'next';
      if (parsed?.track === 'legacy') return 'legacy';
    }
  } catch {
    // Ignore malformed preference file and fall back to legacy.
  }

  return 'legacy';
}

export function resolveDevRendererUrl(
  uiTrack: UiTrack = 'legacy',
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (uiTrack === 'next') {
    const nextUrl = env.FLINT_UI_NEXT_URL?.trim();
    if (nextUrl) return nextUrl;
  }
  const legacyUrl = env.FLINT_RENDERER_URL?.trim();
  return legacyUrl || undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function normalizeCorner(raw?: WindowCorner): 'tl' | 'tr' | 'bl' | 'br' {
  switch ((raw ?? 'br').trim().toLowerCase()) {
    case 'tl':
    case 'top-left':
    case 'top_left':
      return 'tl';
    case 'tr':
    case 'top-right':
    case 'top_right':
      return 'tr';
    case 'bl':
    case 'bottom-left':
    case 'bottom_left':
      return 'bl';
    default:
      return 'br';
  }
}

export function validSparkId(id: string): boolean {
  return (
    id.length > 0 &&
    id.length <= 64 &&
    !id.startsWith('.') &&
    /^[A-Za-z0-9_-]+$/.test(id)
  );
}

export function resolveFlintDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.FLINT_DATA_DIR?.trim();
  if (custom) {
    return custom;
  }
  if (process.platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'flint');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'flint');
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  return path.join(xdgConfig, 'flint');
}

export function resolveSparksRootDir(env: NodeJS.ProcessEnv = process.env): string {
  const dataDir = resolveFlintDataDir(env);
  const canonical = path.join(dataDir, 'data', 'sparks');
  if (fs.existsSync(canonical)) {
    return canonical;
  }
  const legacy = path.join(dataDir, 'sparks');
  if (fs.existsSync(legacy)) {
    return legacy;
  }
  return canonical;
}

/**
 * Resolves the user-confirmed frontend workbench revision index.html under
 * `<flintDataDir>/data/frontend-workbench/revisions/<activeRevision>/index.html`
 * when `state.json` names a valid, non-pending active revision on disk.
 */
export function resolveActiveWorkbenchIndexPath(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  try {
    const workbenchRoot = path.join(resolveFlintDataDir(env), 'data', 'frontend-workbench');
    const statePath = path.join(workbenchRoot, 'state.json');
    if (!fs.existsSync(statePath)) {
      return null;
    }
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw) as {
      activeRevision?: unknown;
      bundledRevision?: unknown;
      pending?: unknown;
    } | null;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    const revisionId =
      typeof parsed.activeRevision === 'string' ? parsed.activeRevision.trim() : '';
    const bundledRevisionId =
      typeof parsed.bundledRevision === 'string' ? parsed.bundledRevision.trim() : '';
    // Never let a stale `bundled-*` snapshot written by another shell/version
    // override this Electron build's own freshly packaged `resources/web-ui/dist`.
    if (
      !revisionId ||
      revisionId.startsWith('bundled-') ||
      (bundledRevisionId && revisionId === bundledRevisionId) ||
      !/^[A-Za-z0-9._-]{1,128}$/.test(revisionId) ||
      (revisionId === '.' || revisionId.includes('..'))
    ) {
      return null;
    }
    const revisionsRoot = path.join(workbenchRoot, 'revisions');
    const revisionIndex = resolveSafeChildPath(revisionsRoot, `${revisionId}/index.html`);
    if (!revisionIndex) {
      return null;
    }
    const stat = fs.statSync(revisionIndex);
    return stat.isFile() ? revisionIndex : null;
  } catch {
    return null;
  }
}

function resolveSharedSparkUiDir(): string | null {
  if (cachedSharedSparkUiDir !== undefined) {
    return cachedSharedSparkUiDir;
  }
  const candidates = [
    ...(process.resourcesPath ? [path.join(process.resourcesPath, 'shared', 'spark-ui')] : []),
    path.resolve(__dirname, '..', '..', '..', 'shared', 'spark-ui'),
    path.resolve(__dirname, '..', '..', 'shared', 'spark-ui'),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      cachedSharedSparkUiDir = candidate;
      return candidate;
    }
  }
  cachedSharedSparkUiDir = null;
  return null;
}

/**
 * Resolves the native window / taskbar icon path cleanly across both packaged
 * (`process.resourcesPath/icons/...`) and dev (`../desktop/icons/...`) layouts.
 */
export function resolveAppIconPath(
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (cachedAppIconPaths.has(platform)) {
    return cachedAppIconPaths.get(platform);
  }

  const iconNames =
    platform === 'win32'
      ? ['openbitfun-app-icon.ico', 'openbitfun-app-icon.png']
      : ['openbitfun-app-icon.png', 'openbitfun-app-icon.ico'];
  const candidates: string[] = [];

  for (const name of iconNames) {
    if (process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'icons', name));
    }
    candidates.push(path.resolve(__dirname, '..', '..', 'desktop', 'icons', name));
  }

  if (process.resourcesPath) {
    candidates.push(
      path.join(process.resourcesPath, 'icons', 'hicolor', '32x32', 'apps', 'openbitfun-desktop.png'),
    );
  }
  candidates.push(
    path.resolve(
      __dirname,
      '..',
      '..',
      'desktop',
      'icons',
      'hicolor',
      '32x32',
      'apps',
      'openbitfun-desktop.png',
    ),
  );

  let resolved: string | undefined;
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      resolved = candidate;
      break;
    }
  }
  cachedAppIconPaths.set(platform, resolved);
  return resolved;
}

function inferWindowKind(label: string, explicit?: AuxiliaryWindowKind): AuxiliaryWindowKind {
  if (explicit) {
    return explicit;
  }
  if (label === SPARK_PIP_WINDOW_LABEL) {
    return 'spark-pip';
  }
  if (label === 'desktop-card' || label.startsWith(DESKTOP_CARD_WINDOW_PREFIX)) {
    return 'desktop-card';
  }
  return 'auxiliary';
}

function validateWindowUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Window URL cannot be empty');
  }
  const parsed = new URL(trimmed);
  if (!ALLOWED_WINDOW_URL_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported window URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

/** Internal display classification only. Never use this as bridge authorization. */
export function isInternalWindowUrl(
  rawUrl: string,
  devRendererUrl: string | undefined = process.env.FLINT_RENDERER_URL,
  nextRendererUrl: string | undefined = process.env.FLINT_UI_NEXT_URL,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (
    parsed.protocol === `${FLINT_APP_SCHEME}:` ||
    parsed.protocol === `${SPARK_SCHEME}:` ||
    parsed.protocol === `${FLINT_PREVIEW_SCHEME}:`
  ) {
    return true;
  }

  for (const candidateUrl of [devRendererUrl, nextRendererUrl]) {
    if (!candidateUrl) continue;
    try {
      const devParsed = new URL(candidateUrl);
      if (['http:', 'https:'].includes(parsed.protocol) && parsed.origin === devParsed.origin) {
        return true;
      }
    } catch {
      // Ignore malformed dev renderer URLs.
    }
  }

  return false;
}

/** Do not compare URL.origin for custom schemes: distinct origins can both serialize as "null". */
function rendererSite(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return null;
    if (url.protocol === 'flint:' && url.host === 'app') return FLINT_APP_ORIGIN;
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin;
    if (url.protocol === 'file:') {
      url.search = url.hash = '';
      return url.href;
    }
  } catch {
    // Empty, detached or malformed document.
  }
  return null;
}

function normalizeQueryString(query?: string): string {
  if (!query) return '';
  const trimmed = query.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('?') ? trimmed : `?${trimmed}`;
}

export function resolveRendererDistIndexPath(uiTrack: UiTrack = 'legacy'): string {
  const cached = cachedDistIndexPaths.get(uiTrack);
  if (cached) {
    return cached;
  }
  const devFallback =
    uiTrack === 'next'
      ? path.resolve(__dirname, '..', '..', 'web-ui-next', 'dist', 'index.html')
      : path.resolve(__dirname, '..', '..', '..', '..', 'dist', 'index.html');
  const candidates =
    uiTrack === 'next'
      ? [
          ...(process.resourcesPath
            ? [
                path.join(process.resourcesPath, 'app.asar', 'web-ui-next', 'dist', 'index.html'),
                path.join(process.resourcesPath, 'web-ui-next', 'dist', 'index.html'),
              ]
            : []),
          path.resolve(__dirname, '..', 'web-ui-next', 'dist', 'index.html'),
          path.resolve(__dirname, '..', '..', '..', 'web-ui-next', 'dist', 'index.html'),
          path.resolve(__dirname, '..', '..', 'web-ui-next', 'dist', 'index.html'),
        ]
      : [
          ...(process.resourcesPath
            ? [
                path.join(process.resourcesPath, 'app.asar', 'web-ui', 'dist', 'index.html'),
                path.join(process.resourcesPath, 'web-ui', 'dist', 'index.html'),
              ]
            : []),
          path.resolve(__dirname, '..', 'web-ui', 'dist', 'index.html'),
          path.resolve(__dirname, '..', '..', '..', '..', 'dist', 'index.html'),
          path.resolve(__dirname, '..', '..', '..', 'web-ui', 'dist', 'index.html'),
          path.resolve(__dirname, '..', '..', 'web-ui', 'dist', 'index.html'),
        ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      cachedDistIndexPaths.set(uiTrack, candidate);
      return candidate;
    }
  }
  cachedDistIndexPaths.set(uiTrack, devFallback);
  return devFallback;
}

export function registerFlintAppSchemePrivileges(): void {
  const privileges = {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
  };
  protocol.registerSchemesAsPrivileged([
    { scheme: FLINT_APP_SCHEME, privileges },
    { scheme: SPARK_SCHEME, privileges },
    { scheme: FLINT_PREVIEW_SCHEME, privileges },
  ]);
}

/**
 * Checks raw URL path + decoded relative path for `..` traversal, backslashes,
 * null bytes, or absolute escapes before resolving under `rootDir`.
 */
export function resolveSafeChildPath(
  rootDir: string,
  relativePath: string,
): string | null {
  if (
    relativePath.includes('\0') ||
    relativePath.includes('\\') ||
    path.isAbsolute(relativePath)
  ) {
    return null;
  }
  const segments = relativePath.split('/');
  if (segments.some(seg => seg === '..')) {
    return null;
  }
  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, relativePath);
  const normalizedRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const normalizedCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const isInside =
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}${path.sep}`);
  return isInside ? candidate : null;
}

// The lexical helper is also used for remote preview paths (which do not exist
// locally). Spark disk reads additionally validate from the installation root,
// not from assets/: either the Spark or assets directory can itself be a junction.
class UnsafeLocalResource extends Error {}

// Windows libuv in Electron 35 (Node 22) leaves `dev = 0n` on `lstat`, while
// `FileHandle.stat()` populates the real volume serial number. Both populate
// the NTFS file ID (`ino`), size, and mtimeNs.
export function sameLocalFileIdentity(
  lstatInfo: Pick<fs.BigIntStats, 'dev' | 'ino' | 'size' | 'mtimeNs'>,
  openedInfo: Pick<fs.BigIntStats, 'dev' | 'ino' | 'size' | 'mtimeNs'>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (lstatInfo.ino !== openedInfo.ino) return false;
  if (platform === 'win32' && lstatInfo.dev === 0n && openedInfo.dev !== 0n) {
    return (
      openedInfo.ino !== 0n &&
      lstatInfo.size === openedInfo.size &&
      lstatInfo.mtimeNs === openedInfo.mtimeNs
    );
  }
  return lstatInfo.dev === openedInfo.dev;
}

/**
 * 识别路径中是否包含 `.asar` 归档段，拆分出归档本体路径与归档内相对路径（POSIX 斜杠）。
 * 用于将 Electron 打包态的 ASAR 虚拟只读资源与普通磁盘目录分流处理。
 */
export function splitAsarArchivePath(
  targetPath: string,
  pathMod: typeof path.win32 | typeof path.posix = path,
): { archivePath: string; innerPath: string } | null {
  const resolved = pathMod.resolve(targetPath);
  const parsed = pathMod.parse(resolved);
  const tail = resolved.slice(parsed.root.length);
  if (!tail) return null;
  const parts = tail.split(pathMod.sep).filter(Boolean);
  const asarIndex = parts.findIndex(seg => seg.length > 5 && seg.toLowerCase().endsWith('.asar'));
  if (asarIndex < 0) return null;
  const archivePath = pathMod.join(parsed.root, ...parts.slice(0, asarIndex + 1));
  const innerPath = parts.slice(asarIndex + 1).join('/');
  return { archivePath, innerPath };
}

async function readAsarLocalResource(
  root: string,
  rootAsar: { archivePath: string; innerPath: string },
  relativePath: string,
  metadataOnly: boolean,
): Promise<Buffer<ArrayBuffer> | null> {
  const candidate = resolveSafeChildPath(root, relativePath);
  if (!candidate) {
    throw new UnsafeLocalResource();
  }
  const candidateAsar = splitAsarArchivePath(candidate);
  const normArchive = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (
    !candidateAsar ||
    normArchive(candidateAsar.archivePath) !== normArchive(rootAsar.archivePath)
  ) {
    throw new UnsafeLocalResource();
  }
  const expectedPrefix = rootAsar.innerPath ? `${rootAsar.innerPath}/` : '';
  if (
    expectedPrefix &&
    normArchive(candidateAsar.innerPath) !== normArchive(rootAsar.innerPath) &&
    !normArchive(candidateAsar.innerPath).startsWith(normArchive(expectedPrefix))
  ) {
    throw new UnsafeLocalResource();
  }

  try {
    // 校验 `.asar` 归档所在的真实磁盘父目录（位于 ASAR 外部），并拒绝符号链接归档。
    const archiveParent = path.dirname(rootAsar.archivePath);
    const realParent = await fsPromises.realpath(archiveParent);
    const expectedArchive = path.join(realParent, path.basename(rootAsar.archivePath));
    const archiveStat = await fsPromises.lstat(expectedArchive);
    if (archiveStat.isSymbolicLink()) {
      throw new UnsafeLocalResource();
    }

    const targetPath = candidateAsar.innerPath
      ? path.join(expectedArchive, ...candidateAsar.innerPath.split('/'))
      : expectedArchive;
    const stat = await fsPromises.stat(targetPath);
    if (!stat.isFile()) {
      return null;
    }
    if (metadataOnly) {
      return Buffer.alloc(0);
    }
    return (await fsPromises.readFile(targetPath)) as Buffer<ArrayBuffer>;
  } catch (error) {
    if (error instanceof UnsafeLocalResource) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP' || code === 'ENOTDIR') throw new UnsafeLocalResource();
    throw error;
  }
}

async function readLocalResource(
  rootDir: string,
  relativePath: string,
  metadataOnly = false,
): Promise<Buffer<ArrayBuffer> | null> {
  const root = path.resolve(rootDir);
  const parts = relativePath.split('/');
  if (!resolveSafeChildPath(root, relativePath) || parts.some(part =>
    !part || part === '.' || (process.platform === 'win32' &&
      (/[.: ]$|[:<>|?*"]/u.test(part) || /^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))) {
    throw new UnsafeLocalResource();
  }

  // Electron 打包态的 `.asar` 虚拟路径不支持 `open(O_NOFOLLOW)` 与底层 `handle.stat()`，
  // 改走严格限定在同归档与同子前缀内的只读 `stat + readFile` 路径；
  // 普通磁盘目录（开发态、workbench revisions、Spark 目录）继续走原有严格 TOCTOU 校验。
  const rootAsar = splitAsarArchivePath(root);
  if (rootAsar) {
    return readAsarLocalResource(root, rootAsar, relativePath, metadataOnly);
  }

  try {
    const realParent = await fsPromises.realpath(path.dirname(root));
    const expectedRoot = path.join(realParent, path.basename(root));
    const checkChain = async () => {
      let current = expectedRoot;
      let stat = await fsPromises.lstat(current, { bigint: true });
      for (const part of parts) {
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new UnsafeLocalResource();
        current = path.join(current, part);
        stat = await fsPromises.lstat(current, { bigint: true });
      }
      if (!stat.isFile() || stat.isSymbolicLink() ||
          path.relative(current, await fsPromises.realpath(current)) !== '') {
        throw new UnsafeLocalResource();
      }
      return { current, stat };
    };
    const before = await checkChain();
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const handle = await fsPromises.open(before.current, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
    try {
      // Never re-open the pathname for the actual read. A replaced/junctioned
      // component between inspection and open must not hand us another file.
      const opened = await handle.stat({ bigint: true });
      const after = await checkChain();
      if (
        !opened.isFile() ||
        [before.stat, after.stat].some(s => !sameLocalFileIdentity(s, opened))
      ) {
        throw new UnsafeLocalResource();
      }
      return metadataOnly ? Buffer.alloc(0) : await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP' || code === 'ENOTDIR') throw new UnsafeLocalResource();
    throw error;
  }
}

function sparkResourceFailure(error: unknown): Response {
  return error instanceof UnsafeLocalResource
    ? new Response('Forbidden', { status: 403 })
    : new Response('Spark resource unavailable', { status: 500 });
}

function hasRawTraversal(rawUrl: string): boolean {
  const withoutScheme = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
  const pathPart = withoutScheme.split(/[?#]/, 1)[0] ?? '';
  const firstSlash = pathPart.indexOf('/');
  const rawPathname = firstSlash >= 0 ? pathPart.slice(firstSlash) : '';
  if (rawPathname.includes('\\') || rawPathname.includes('\0')) {
    return true;
  }
  return rawPathname.split('/').some(seg => {
    if (seg === '..') return true;
    try {
      const decoded = decodeURIComponent(seg);
      return decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0');
    } catch {
      return true;
    }
  });
}

function mimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function buildFrameAncestors(): string {
  const origins = [
    "'self'",
    FLINT_APP_ORIGIN,
    'http://localhost:1422',
    'http://127.0.0.1:1422',
    'http://localhost:1423',
    'http://127.0.0.1:1423',
  ];
  for (const rawUrl of [process.env.FLINT_RENDERER_URL, process.env.FLINT_UI_NEXT_URL]) {
    if (!rawUrl) continue;
    try {
      const origin = new URL(rawUrl).origin;
      if (!origins.includes(origin)) {
        origins.push(origin);
      }
    } catch {
      // Ignore invalid dev URL.
    }
  }
  return origins.join(' ');
}

/**
 * Returns the validated spark id when `rawUrl` targets the internal
 * one-time migration host page (`flint://app/__flint-migrate-host?spark=<id>`).
 */
export function readMigrationHostSparkId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.pathname !== MIGRATION_HOST_PATHNAME) return null;
    const sparkId = parsed.searchParams.get('spark') ?? '';
    return validSparkId(sparkId) ? sparkId.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** A document navigation selects one revision. A miss is a real selection
 * (bundled UI), not a reason to synchronously reopen state.json on every asset. */
export function createFlintAppProtocolHandler(
  options?: ProtocolHandlerOptions,
  resolveWorkbench = resolveActiveWorkbenchIndexPath,
): (request: Request) => Promise<Response> {
  let selected: string | null | undefined;
  return request => {
    if (options?.uiTrack !== 'next' && options?.allowWorkbenchRevision && !options.distIndexPath &&
        (selected === undefined || request.mode === 'navigate' || request.destination === 'document' ||
         request.headers.get('sec-fetch-dest') === 'document' ||
         ['/', '/index.html'].includes(new URL(request.url).pathname))) {
      selected = resolveWorkbench(options.env);
    }
    return handleFlintAppProtocolRequest(request, options, selected ?? null);
  };
}

export async function handleFlintAppProtocolRequest(
  request: Request,
  options?: ProtocolHandlerOptions,
  selectedWorkbench?: string | null,
): Promise<Response> {
  const uiTrack: UiTrack = options?.uiTrack ?? 'legacy';
  // Never allow legacy frontend-workbench revisions to hijack the next UI track.
  const allowWorkbench = uiTrack !== 'next' && Boolean(options?.allowWorkbenchRevision);
  const workbenchIndex =
    !options?.distIndexPath && allowWorkbench
      ? (selectedWorkbench === undefined ? resolveActiveWorkbenchIndexPath(options?.env) : selectedWorkbench)
      : null;
  const distIndex = options?.distIndexPath ?? workbenchIndex ?? resolveRendererDistIndexPath(uiTrack);
  const distDir = path.dirname(distIndex);
  const resourceRoot = workbenchIndex ? resolveFlintDataDir(options?.env) : distDir;
  const prefix = workbenchIndex ? path.relative(resourceRoot, distDir).split(path.sep).join('/') + '/' : '';
  const readAsset = (rel: string, head = false) => readLocalResource(resourceRoot, prefix + rel, head);
  const indexName = path.basename(distIndex);
  const head = request.method === 'HEAD';

  let distIndexExists = false;
  try {
    distIndexExists = Boolean(await readAsset(indexName, true));
  } catch (err) {
    if (err instanceof UnsafeLocalResource) return new Response('Forbidden', { status: 403 });
    distIndexExists = false;
  }

  // Internal one-time migration host page (sparkIdbMigration.ts): serves a
  // minimal `flint://app` document embedding the spark migration frame so the
  // import frame's storage key matches the live Spark surface partition.
  const migrationHostSparkId = readMigrationHostSparkId(request.url);
  if (migrationHostSparkId) {
    return migrationPageResponse(buildMigrationHostPage(`spark://${migrationHostSparkId}.localhost`));
  }

  if (!distIndexExists) {
    const isSmoke =
      (options?.env?.FLINT_ELECTRON_SMOKE ?? process.env.FLINT_ELECTRON_SMOKE) === '1';
    if (isSmoke) {
      return new Response(
        '<!doctype html><html><head><meta charset="utf-8"><title>Flint Smoke Probe</title></head><body><div id="root">Flint Electron Shell</div></body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    }
    const escapedPath = distIndex
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    return new Response(
      `<!doctype html><html><head><meta charset="utf-8"><title>Flint Startup Error</title>` +
        `<style>body{font-family:system-ui,-apple-system,sans-serif;background:#111318;color:#e5e7eb;margin:0;padding:40px;line-height:1.6}` +
        `.card{max-width:640px;margin:48px auto;background:#1a1e27;border:1px solid #2d3340;border-radius:12px;padding:24px}` +
        `code{background:#0f1218;padding:2px 6px;border-radius:4px;word-break:break-all}` +
        `button{margin-top:16px;padding:8px 16px;border-radius:8px;border:none;background:#3b82f6;color:#fff;cursor:pointer;font-size:14px}</style>` +
        `</head><body><div class="card"><h2>Flint frontend assets not found</h2>` +
        `<p>The bundled web UI entry file is missing: <code>${escapedPath}</code></p>` +
        `<p>Please repair or reinstall Flint, or click Retry if a build/update is still completing.</p>` +
        `<button onclick="location.reload()">Retry</button></div></body></html>`,
      { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } },
    );
  }

  if (hasRawTraversal(request.url)) {
    return new Response('Forbidden', { status: 403 });
  }

  let relativePath = indexName;
  try {
    const parsed = new URL(request.url);
    const decoded = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
    if (decoded.length > 0) {
      relativePath = decoded;
    }
  } catch {
    return new Response('Bad Request', { status: 400 });
  }

  try {
    let bytes = await readAsset(relativePath, head);
    if (bytes === null && !path.extname(relativePath)) {
      relativePath = indexName;
      bytes = await readAsset(indexName, head);
    }
    if (bytes === null) return new Response('Not Found', { status: 404 });
    return new Response(head ? null : bytes, { headers: { 'content-type': mimeTypeForPath(relativePath) } });
  } catch (err) {
    return new Response(err instanceof UnsafeLocalResource ? 'Forbidden' : 'Resource unavailable',
      { status: err instanceof UnsafeLocalResource ? 403 : 500 });
  }
}

// CSP host sources are syntax, not escaped text. Only a known, approved
// net.allow shape may contribute sources; never interpolate arbitrary tokens.
function approvedNetworkSources(permissions: unknown): string[] {
  const allow = (permissions as { net?: { allow?: unknown } } | null)?.net?.allow;
  if (!Array.isArray(allow) || !allow.every(host => typeof host === 'string' && (
    host === '*' || (host.length <= 253 && host.split('.').every((label: string) =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)))))) return [];
  if (allow.includes('*')) return ['https:', 'http:'];
  return [...new Set((allow as string[]).flatMap(host =>
    ['https', 'http'].flatMap(scheme => [`${scheme}://${host}:*`, `${scheme}://*.${host}:*`])))];
}

export async function handleSparkProtocolRequest(
  request: Request,
  options?: ProtocolHandlerOptions,
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        allow: 'GET, HEAD',
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  if (hasRawTraversal(request.url)) {
    return new Response('Forbidden', { status: 403 });
  }

  let parsed: URL;
  try {
    parsed = new URL(request.url);
  } catch {
    return new Response('Bad Request', { status: 400 });
  }

  const host = parsed.hostname.toLowerCase();
  const rawSparkId = host.endsWith('.localhost') ? host.slice(0, -'.localhost'.length) : '';
  const sparkId = validSparkId(rawSparkId) ? rawSparkId : null;
  const pathname = parsed.pathname || '/';
  const sparksRoot = options?.sparksRoot ?? resolveSparksRootDir();

  if (pathname === '/favicon.ico') {
    return new Response(null, { status: 204 });
  }

  if (pathname === '/health') {
    if (sparkId) {
      let exists: boolean;
      try {
        exists = Boolean(await readLocalResource(sparksRoot, `${sparkId}/compiled.html`, true)
          ?? await readLocalResource(sparksRoot, `${sparkId}/spark.json`, true));
      } catch (error) {
        return sparkResourceFailure(error);
      }
      const body = method === 'HEAD' ? null : JSON.stringify({
        ok: exists,
        origin: `${SPARK_SCHEME}://${sparkId}.localhost/`,
        sparkId,
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    }
    return new Response(method === 'HEAD' ? null : JSON.stringify({ ok: true, origin: null }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  }

  if (pathname === '/_shared/spark-ui.css' || pathname === '/_shared/spark-ui-helper.js') {
    const sharedDir = options?.sharedSparkUiDir ?? resolveSharedSparkUiDir();
    if (!sharedDir) {
      return new Response('Not Found', { status: 404 });
    }
    const fileName = pathname.slice('/_shared/'.length);
    try {
      const content = await readLocalResource(sharedDir, fileName, method === 'HEAD');
      if (!content) return new Response('Not Found', { status: 404 });
      return new Response(method === 'HEAD' ? null : content, {
        status: 200,
        headers: {
          'content-type': mimeTypeForPath(fileName),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'cross-origin-resource-policy': 'cross-origin',
        },
      });
    } catch (error) {
      return sparkResourceFailure(error);
    }
  }

  if (!sparkId) {
    return new Response('Spark not specified', { status: 404 });
  }

  // Internal one-time migration frame (sparkIdbMigration.ts): a blank page
  // whose only purpose is to carry the `spark://<id>.localhost` storage key
  // so the main process can execute IndexedDB import scripts inside the
  // exact partition the live Spark surface uses.
  if (pathname === MIGRATION_FRAME_PATHNAME) {
    return migrationPageResponse(buildBlankMigrationFramePage(sparkId));
  }

  if (SPARK_PRIVATE_FILES.has(pathname) || pathname.startsWith('/data.db/')) {
    return new Response('Forbidden', { status: 403 });
  }

  if (pathname.startsWith('/assets/')) {
    let decodedRel: string;
    try {
      decodedRel = decodeURIComponent(pathname.slice('/assets/'.length));
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
    if (!decodedRel) {
      return new Response('Bad Request', { status: 400 });
    }
    try {
      const bytes = await readLocalResource(sparksRoot, `${sparkId}/assets/${decodedRel}`, method === 'HEAD');
      if (!bytes) return new Response('Not Found', { status: 404 });
      return new Response(method === 'HEAD' ? null : bytes, {
        status: 200,
        headers: {
          'content-type': mimeTypeForPath(decodedRel),
          'content-security-policy': "default-src 'none'; sandbox",
          'cross-origin-resource-policy': 'cross-origin',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        },
      });
    } catch (error) {
      return sparkResourceFailure(error);
    }
  }

  if (pathname === '/' || pathname === '/index.html' || pathname === '') {
    let html: string | null = null;
    let marketStrict = false;
    let network: string[] = [];
    type RuntimeRecord = {
      compiled_html?: unknown;
      compiledHtml?: unknown;
      runtime_profile?: unknown;
      runtimeProfile?: unknown;
      permissions?: unknown;
    };
    const applyRecord = (record: RuntimeRecord) => {
      const profile = record.runtime_profile ?? record.runtimeProfile;
      marketStrict ||= profile === 'market_strict';
      network = (profile == null || profile === 'compatibility') ? approvedNetworkSources(record.permissions) : [];
      const candidate = record.compiled_html ?? record.compiledHtml;
      if (html === null && typeof candidate === 'string' && candidate.length > 0) html = candidate;
    };
    try {
      const compiled = await readLocalResource(sparksRoot, `${sparkId}/compiled.html`);
      if (compiled?.length) html = compiled.toString('utf8');
      const record = await readLocalResource(sparksRoot, `${sparkId}/spark.json`)
        ?? await readLocalResource(sparksRoot, `${sparkId}/meta.json`);
      if (record) applyRecord(JSON.parse(record.toString('utf8')) as RuntimeRecord);
    } catch (error) {
      // In particular, never turn a rejected path into a second read via RPC.
      return sparkResourceFailure(error);
    }

    if (html === null && options?.daemonInvoke) {
      try {
        const record = await options.daemonInvoke<RuntimeRecord>('flint_spark_get', { request: { sparkId } });
        if (record) applyRecord(record);
      } catch {
        html = null;
      }
    }

    if (html === null) {
      return new Response('Spark not found', { status: 404 });
    }

    // A meta CSP only applies after Chromium parses it. Reviewed packages
    // receive their strict policy as a response header, before any source HTML.
    const csp = marketStrict ? [
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'",
      "img-src data: blob:; font-src data:; media-src 'none'; frame-src 'none'; child-src 'none'",
      "worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
      `frame-ancestors ${buildFrameAncestors()}`,
    ].join('; ') : [
      "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-src 'none'",
      ["img-src 'self' data: blob:", ...network].join(' '),
      ["media-src 'self' data: blob:", ...network].join(' '),
      "font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'",
      ["connect-src 'self'", ...network].join(' '),
      `frame-ancestors ${buildFrameAncestors()}`,
    ].join('; ');

    return new Response(method === 'HEAD' ? null : html, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': csp,
        'x-dns-prefetch-control': 'off',
        'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
        'cross-origin-resource-policy': 'cross-origin',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      },
    });
  }

  return new Response('Not Found', { status: 404 });
}

interface HtmlPreviewReadReply {
  ok?: boolean;
  error?: { code?: string; message?: string };
  resource?: {
    metadata?: { mimeType?: string; scriptsAllowed?: boolean };
    dataBase64?: string | null;
  };
}

export async function handleFlintPreviewProtocolRequest(
  request: Request,
  options?: ProtocolHandlerOptions,
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' },
    });
  }

  if (hasRawTraversal(request.url)) {
    return new Response('Forbidden', { status: 403 });
  }

  let parsed: URL;
  try {
    parsed = new URL(request.url);
  } catch {
    return new Response('Bad Request', { status: 400 });
  }

  const sessionId = parsed.hostname.trim();
  if (!sessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
    return new Response('Invalid preview session', { status: 400 });
  }

  let resourcePath = '';
  try {
    resourcePath = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
  } catch {
    return new Response('Bad Request', { status: 400 });
  }

  if (resourcePath) {
    const safeCheck = resolveSafeChildPath('/preview-root', resourcePath);
    if (!safeCheck) {
      return new Response('Forbidden', { status: 403 });
    }
  }

  if (!options?.daemonInvoke) {
    return new Response('HTML preview daemon backend unavailable', { status: 503 });
  }

  let reply: HtmlPreviewReadReply;
  try {
    reply = await options.daemonInvoke<HtmlPreviewReadReply>('html_preview_read_resource', {
      request: {
        sessionId,
        ...(resourcePath ? { resourcePath } : {}),
        metadataOnly: method === 'HEAD',
        offset: 0,
      },
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/escapes|traversal|outside|forbidden/i.test(msg)) {
      return new Response('Forbidden', { status: 403 });
    }
    return new Response('Preview session not found', { status: 404 });
  }

  if (!reply?.ok || !reply.resource) {
    return new Response(reply?.error?.message ?? 'Preview resource not found', { status: 404 });
  }

  const mime = reply.resource.metadata?.mimeType || 'application/octet-stream';
  const contentType =
    mime.startsWith('text/') && !mime.includes('charset=') ? `${mime}; charset=utf-8` : mime;
  const body =
    method === 'HEAD'
      ? null
      : Buffer.from(reply.resource.dataBase64 ?? '', 'base64');

  // Only the session owner can opt in. Neither the URL nor preview markup
  // controls this policy. It applies equally to the entry and to subresources.
  const scripts = reply.resource.metadata?.scriptsAllowed === true;
  const csp = [
    scripts ? "sandbox allow-scripts" : "sandbox",
    "default-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'",
    "form-action 'none'; base-uri 'none'; img-src 'self' data:; media-src 'self' data:",
    "font-src 'self' data:; style-src 'self' 'unsafe-inline'",
    scripts ? "script-src 'self' 'unsafe-inline'" : "script-src 'none'",
    `frame-ancestors ${buildFrameAncestors()}`,
  ].join('; ');

  return new Response(body, {
    status: 200,
    headers: {
      'content-type': contentType,
      'content-security-policy': csp,
      'x-dns-prefetch-control': 'off',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'cross-origin',
    },
  });
}

export function registerFlintAppProtocolHandler(options?: ProtocolHandlerOptions): void {
  if (flintProtocolsRegistered) {
    return;
  }
  flintProtocolsRegistered = true;

  protocol.handle(FLINT_APP_SCHEME, createFlintAppProtocolHandler(options));
  protocol.handle(SPARK_SCHEME, request => handleSparkProtocolRequest(request, options));
  protocol.handle(FLINT_PREVIEW_SCHEME, request =>
    handleFlintPreviewProtocolRequest(request, options),
  );
}

function positionWindowAtCorner(win: BrowserWindow, corner: WindowCorner): void {
  if (win.isDestroyed()) return;
  const bounds = win.getBounds();
  const display = screen.getDisplayMatching(bounds);
  const area = display.workArea;
  const normalized = normalizeCorner(corner);

  const left = area.x + CORNER_MARGIN_PX;
  const right = Math.max(left, area.x + area.width - bounds.width - CORNER_MARGIN_PX);
  const top = area.y + CORNER_MARGIN_PX;
  const bottom = Math.max(top, area.y + area.height - bounds.height - CORNER_MARGIN_PX);

  const x = normalized === 'tl' || normalized === 'bl' ? left : right;
  const y = normalized === 'tl' || normalized === 'tr' ? top : bottom;
  win.setPosition(Math.round(x), Math.round(y));
}

function toSummary(entry: ManagedWindowEntry): WindowSummaryPayload {
  const { window: win } = entry;
  return {
    label: entry.label,
    kind: entry.kind,
    title: win.isDestroyed() ? '' : win.getTitle(),
    visible: win.isDestroyed() ? false : win.isVisible(),
    focused: win.isDestroyed() ? false : win.isFocused(),
    alwaysOnTop: win.isDestroyed() ? false : win.isAlwaysOnTop(),
  };
}

export class FlintWindowManager {
  private readonly registry = new Map<string, ManagedWindowEntry>();
  private readonly preloadPath: string;
  private uiTrack: UiTrack;

  constructor(
    preloadPath: string = path.join(__dirname, 'preload.js'),
    uiTrack: UiTrack = 'legacy',
  ) {
    this.preloadPath = preloadPath;
    this.uiTrack = uiTrack;
  }

  setUiTrack(uiTrack: UiTrack): void {
    this.uiTrack = uiTrack;
  }

  getUiTrack(): UiTrack {
    return this.uiTrack;
  }

  registerMainWindow(win: BrowserWindow, isDecorated: boolean = false): void {
    this.registry.set(MAIN_WINDOW_LABEL, {
      label: MAIN_WINDOW_LABEL,
      kind: 'main',
      window: win,
      role: 'main',
      isDecorated,
    });
    this.attachCommonWindowEvents(this.registry.get(MAIN_WINDOW_LABEL)!);
  }

  getMainWindow(): BrowserWindow | null {
    const entry = this.registry.get(MAIN_WINDOW_LABEL);
    if (!entry || entry.window.isDestroyed()) {
      return null;
    }
    return entry.window;
  }

  getWindowByLabel(label: string): BrowserWindow | null {
    const entry = this.registry.get(label);
    if (!entry || entry.window.isDestroyed()) {
      return null;
    }
    return entry.window;
  }

  /** Bind privileges to the registered webContents AND its current top-level document. */
  allowsIpc(event: Pick<Electron.IpcMainEvent, 'sender' | 'senderFrame'>, channel: string, args: readonly unknown[]): boolean {
    const { sender, senderFrame } = event;
    if (sender.isDestroyed() || !senderFrame || senderFrame.detached || senderFrame !== sender.mainFrame) return false;
    const entry = [...this.registry.values()].find(({ window }) => !window.isDestroyed() && window.webContents === sender);
    if (!entry || !this.isBridgeDocument(entry, senderFrame.url)) return false;
    if (entry.role === 'main') return true;
    // Card RPCs are scoped to the issuing card. No generic daemon fallback for other windows.
    if (channel === IPC_CHANNELS.TRANSPORT_INVOKE) {
      const [command, params] = args;
      if (command === 'show_main_window') return true;
      const cardId = (params as { request?: { cardId?: unknown } } | null)?.request?.cardId;
      return typeof command === 'string' && CARD_COMMANDS.has(command) &&
        cardId === entry.label.slice(DESKTOP_CARD_WINDOW_PREFIX.length);
    }
    if (channel === IPC_CHANNELS.TRANSPORT_EMIT) return args[0] === 'agent-companion://open-session';
    return CARD_CHANNELS.has(channel);
  }

  bridgeArguments(role: 'main' | 'desktop-card', label: string): string[] {
    const devUrl = resolveDevRendererUrl(this.uiTrack);
    const entryUrl = devUrl ?? (flintProtocolsRegistered ? FLINT_APP_ORIGIN :
      pathToFileURL(resolveRendererDistIndexPath(this.uiTrack)).href);
    return [
      `--flint-window-role=${role}`,
      `--flint-window-label=${label}`,
      `--flint-bridge-site=${rendererSite(entryUrl)}`,
    ];
  }

  private isBridgeDocument(entry: ManagedWindowEntry, rawUrl: string): boolean {
    if (entry.role !== 'main' && entry.role !== 'desktop-card') return false;
    const site = rendererSite(rawUrl);
    if (!site) return false;
    if (site === FLINT_APP_ORIGIN) return true;
    const devUrl = resolveDevRendererUrl(this.uiTrack);
    if (devUrl) return site === rendererSite(devUrl);
    return !flintProtocolsRegistered && site === pathToFileURL(resolveRendererDistIndexPath(this.uiTrack)).href;
  }

  isWindowDecorated(win: BrowserWindow): boolean {
    for (const entry of this.registry.values()) {
      if (entry.window === win) {
        return entry.isDecorated;
      }
    }
    return false;
  }

  setWindowDecorations(win: BrowserWindow, decorations: boolean): void {
    for (const entry of this.registry.values()) {
      if (entry.window === win) {
        entry.isDecorated = Boolean(decorations);
        return;
      }
    }
  }

  private deliverHostEvent(entry: ManagedWindowEntry, envelope: HostEventEnvelope): void {
    const win = entry.window;
    if (win.isDestroyed() || win.webContents.isDestroyed()) return;
    if (entry.role !== 'main' && !(entry.role === 'desktop-card' &&
        envelope.event === 'desktop-card://changed' &&
        (envelope.payload as { cardId?: unknown } | null)?.cardId === entry.label.slice(DESKTOP_CARD_WINDOW_PREFIX.length))) return;
    const frame = win.webContents.mainFrame;
    if (frame && !frame.detached && this.isBridgeDocument(entry, frame.url)) frame.send(IPC_CHANNELS.TRANSPORT_EVENT, envelope);
  }

  broadcastHostEvent(envelope: HostEventEnvelope): void {
    for (const entry of this.registry.values()) this.deliverHostEvent(entry, envelope);
  }

  sendHostEventTo(target: string, envelope: HostEventEnvelope): void {
    const entry = this.registry.get(target);
    if (entry) this.deliverHostEvent(entry, envelope);
  }

  loadRenderer(win: BrowserWindow, query?: string): string {
    const normalizedQuery = normalizeQueryString(query);
    const devUrl = resolveDevRendererUrl(this.uiTrack);
    if (devUrl) {
      const target = new URL(devUrl);
      if (!['http:', 'https:', 'file:'].includes(target.protocol) &&
          !(target.protocol === 'flint:' && target.host === 'app')) {
        throw new Error('Invalid desktop renderer URL');
      }
      if (
        normalizedQuery &&
        (target.protocol === 'http:' ||
          target.protocol === 'https:' ||
          target.protocol === 'file:' ||
          target.protocol === `${FLINT_APP_SCHEME}:`)
      ) {
        const extra = new URLSearchParams(normalizedQuery.slice(1));
        for (const [key, value] of extra.entries()) {
          target.searchParams.set(key, value);
        }
      }
      const targetUrl = target.toString();
      void win.loadURL(targetUrl).catch(error => {
        console.error(`[flint-electron] Failed to load dev renderer URL ${targetUrl}:`, error);
      });
      return targetUrl;
    }

    if (flintProtocolsRegistered) {
      const targetUrl = `${FLINT_APP_ORIGIN}/index.html${normalizedQuery}`;
      void win.loadURL(targetUrl).catch(error => {
        console.error(`[flint-electron] Failed to load app protocol URL ${targetUrl}:`, error);
      });
      return targetUrl;
    }

    const distIndex = resolveRendererDistIndexPath(this.uiTrack);
    if (normalizedQuery) {
      const search = Object.fromEntries(new URLSearchParams(normalizedQuery.slice(1)).entries());
      void win.loadFile(distIndex, { query: search }).catch(error => {
        console.error(`[flint-electron] Failed to load renderer file ${distIndex}:`, error);
      });
    } else {
      void win.loadFile(distIndex).catch(error => {
        console.error(`[flint-electron] Failed to load renderer file ${distIndex}:`, error);
      });
    }
    return pathToFileURL(distIndex).toString();
  }

  private async loadSparkPip(
    entry: ManagedWindowEntry,
    url: string,
    focus: boolean | undefined,
  ): Promise<WindowSummaryPayload> {
    const win = entry.window;
    entry.cancelPipNavigation?.();
    const cancelled = () => new Error('Spark PiP navigation superseded or window closed');
    let cancel!: () => void;
    const ownsWindow = () => entry.cancelPipNavigation === cancel &&
      this.registry.get(entry.label) === entry && !win.isDestroyed();
    try {
      // The loadURL promise belongs to this navigation. Window-wide finish/fail
      // events cannot distinguish two requests, especially for the same URL.
      await new Promise<void>((resolve, reject) => {
        cancel = () => reject(cancelled());
        entry.cancelPipNavigation = cancel;
        if (win.isVisible()) win.hide();
        win.loadURL(url).then(resolve, reject);
      });
      if (!ownsWindow()) throw cancelled();
      if (win.isMinimized()) win.restore();
      win.show();
      if (focus !== false) win.focus();
      return toSummary(entry);
    } catch (error) {
      // A failed reuse may have replaced the old document with an error page.
      // Retire it rather than claiming either document is still visible.
      if (ownsWindow()) win.destroy();
      throw error;
    } finally {
      if (entry.cancelPipNavigation === cancel) delete entry.cancelPipNavigation;
    }
  }

  openAuxiliaryWindow(options: OpenAuxiliaryWindowPayload & {
    kind: Exclude<AuxiliaryWindowKind, 'spark-pip'>;
  }): WindowSummaryPayload;
  openAuxiliaryWindow(options: OpenAuxiliaryWindowPayload): WindowSummaryPayload | Promise<WindowSummaryPayload>;
  openAuxiliaryWindow(options: OpenAuxiliaryWindowPayload): WindowSummaryPayload | Promise<WindowSummaryPayload> {
    const label = options.label?.trim();
    if (!label) {
      throw new Error('Auxiliary window label cannot be empty');
    }

    if (label === MAIN_WINDOW_LABEL) {
      const mainWin = this.getMainWindow();
      if (!mainWin) {
        throw new Error('Main window is not active');
      }
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
      return toSummary(this.registry.get(MAIN_WINDOW_LABEL)!);
    }

    const kind = inferWindowKind(label, options.kind);
    const validatedUrl = options.url ? validateWindowUrl(options.url) : undefined;
    if (kind === 'spark-pip' && !validatedUrl) throw new Error('Spark PiP requires a target URL');
    const role = auxiliaryRole(label, kind, validatedUrl);

    const existing = this.registry.get(label);
    if (existing && !existing.window.isDestroyed()) {
      if (existing.role !== role || existing.kind !== kind) {
        this.registry.delete(label);
        existing.window.destroy();
      } else {
        const win = existing.window;
        if (options.title) {
          win.setTitle(options.title);
        }
        if (typeof options.alwaysOnTop === 'boolean') {
          win.setAlwaysOnTop(options.alwaysOnTop, options.alwaysOnTop ? 'floating' : 'normal');
        }
        if (typeof options.width === 'number' && typeof options.height === 'number') {
          const width =
            kind === 'spark-pip'
              ? clamp(Math.round(options.width), PIP_MIN_WIDTH, PIP_MAX_WIDTH)
              : Math.max(120, Math.round(options.width));
          const height =
            kind === 'spark-pip'
              ? clamp(Math.round(options.height), PIP_MIN_HEIGHT, PIP_MAX_HEIGHT)
              : Math.max(80, Math.round(options.height));
          win.setContentSize(width, height);
        }
        if (options.corner) {
          positionWindowAtCorner(win, options.corner);
        } else if (typeof options.x === 'number' && typeof options.y === 'number') {
          win.setPosition(Math.round(options.x), Math.round(options.y));
        }
        if (validatedUrl) {
          if (kind === 'spark-pip') return this.loadSparkPip(existing, validatedUrl, options.focus);
          void win.loadURL(validatedUrl);
        } else if (options.query) {
          this.loadRenderer(win, options.query);
        }
        if (win.isMinimized()) win.restore();
        win.show();
        if (options.focus !== false) {
          win.focus();
        }
        return toSummary(existing);
      }
    }

    const constructorOptions = this.buildWindowOptions(label, kind, options);
    const win = new BrowserWindow(constructorOptions);

    if (kind === 'spark-pip' || options.alwaysOnTop) {
      win.setAlwaysOnTop(true, 'floating');
    }

    const entry: ManagedWindowEntry = {
      label,
      kind,
      window: win,
      role,
      isDecorated: constructorOptions.frame !== false,
    };
    this.registry.set(label, entry);
    this.attachCommonWindowEvents(entry);

    if (kind === 'spark-pip') {
      if (options.corner || (options.x === undefined && options.y === undefined)) {
        positionWindowAtCorner(win, options.corner ?? 'br');
      }
      return this.loadSparkPip(entry, validatedUrl!, options.focus);
    }

    let initialLoadCompleted = false;
    win.webContents.once('did-finish-load', () => {
      initialLoadCompleted = true;
    });
    win.webContents.on(
      'did-fail-load',
      (_event, errorCode, errorDescription, failedUrl, isMainFrame) => {
        if (!isMainFrame || errorCode === -3 || initialLoadCompleted) {
          return;
        }
        console.warn(
          `[FlintWindowManager] Auxiliary window '${label}' failed to load (${errorCode}): ${errorDescription} [${failedUrl}]`,
        );
        const current = this.registry.get(label);
        if (current?.window === win) {
          this.registry.delete(label);
        }
        if (!win.isDestroyed()) {
          win.destroy();
        }
      },
    );

    const cancelAuxiliaryReveal = attachAuxiliaryWindowReveal(win, {
      focus: options.focus,
      beforeShow: () => {
        if (options.corner) {
          positionWindowAtCorner(win, options.corner);
        }
      },
    });
    win.webContents.once('did-fail-load', (_event, errorCode, _desc, _url, isMainFrame) => {
      if (isMainFrame && errorCode !== -3 && !initialLoadCompleted) {
        cancelAuxiliaryReveal();
      }
    });

    if (validatedUrl) {
      void win.loadURL(validatedUrl);
    } else {
      const defaultQuery =
        kind === 'desktop-card' && !options.query
          ? `?openbitfunWindow=desktop-card&cardId=${encodeURIComponent(
              label.startsWith(DESKTOP_CARD_WINDOW_PREFIX)
                ? label.slice(DESKTOP_CARD_WINDOW_PREFIX.length)
                : label,
            )}`
          : options.query;
      this.loadRenderer(win, defaultQuery);
    }

    return toSummary(entry);
  }

  closeWindowByLabel(label: string): boolean {
    const win = this.getWindowByLabel(label);
    if (!win) {
      return false;
    }
    win.close();
    return true;
  }

  focusWindowByLabel(label: string): boolean {
    if (this.registry.get(label)?.cancelPipNavigation) return false;
    const win = this.getWindowByLabel(label);
    if (!win) {
      return false;
    }
    if (win.isMinimized()) {
      win.restore();
    }
    win.show();
    win.focus();
    return true;
  }

  snapWindowToCorner(label: string, corner: WindowCorner): boolean {
    const win = this.getWindowByLabel(label);
    if (!win) {
      return false;
    }
    positionWindowAtCorner(win, corner);
    return true;
  }

  listOpenWindows(): WindowSummaryPayload[] {
    const summaries: WindowSummaryPayload[] = [];
    for (const [label, entry] of this.registry.entries()) {
      if (entry.window.isDestroyed()) {
        this.registry.delete(label);
        continue;
      }
      summaries.push(toSummary(entry));
    }
    return summaries;
  }

  buildWindowOptions(
    label: string,
    kind: AuxiliaryWindowKind,
    options: OpenAuxiliaryWindowPayload,
  ): BrowserWindowConstructorOptions {
    const role = auxiliaryRole(label, kind, options.url ? validateWindowUrl(options.url) : undefined);
    const isPip = kind === 'spark-pip';
    const isCard = kind === 'desktop-card';

    const width = isPip
      ? clamp(Math.round(options.width ?? PIP_DEFAULT_WIDTH), PIP_MIN_WIDTH, PIP_MAX_WIDTH)
      : Math.max(120, Math.round(options.width ?? (isCard ? 360 : 960)));
    const height = isPip
      ? clamp(Math.round(options.height ?? PIP_DEFAULT_HEIGHT), PIP_MIN_HEIGHT, PIP_MAX_HEIGHT)
      : Math.max(80, Math.round(options.height ?? (isCard ? 420 : 680)));

    const minWidth = options.minWidth ?? (isPip ? PIP_MIN_WIDTH : isCard ? 240 : 400);
    const minHeight = options.minHeight ?? (isPip ? PIP_MIN_HEIGHT : isCard ? 180 : 300);

    const frame = options.frame ?? !(isPip || isCard);
    const transparent = options.transparent ?? false;
    const alwaysOnTop = options.alwaysOnTop ?? isPip;
    const skipTaskbar = options.skipTaskbar ?? (isPip || isCard);
    const resizable = options.resizable ?? true;

    const appIconPath = resolveAppIconPath();

    return {
      title: options.title ?? (isPip ? 'Flint Spark PiP' : isCard ? 'Flint Card' : 'Flint'),
      ...(appIconPath ? { icon: appIconPath } : {}),
      width,
      height,
      minWidth,
      minHeight,
      ...(typeof options.x === 'number' ? { x: Math.round(options.x) } : {}),
      ...(typeof options.y === 'number' ? { y: Math.round(options.y) } : {}),
      show: false,
      frame,
      transparent,
      alwaysOnTop,
      skipTaskbar,
      resizable,
      webPreferences: {
        ...(role === 'desktop-card'
          ? {
              preload: this.preloadPath,
              additionalArguments: this.bridgeArguments('desktop-card', label),
            }
          : {}),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    };
  }

  private attachCommonWindowEvents(entry: ManagedWindowEntry): void {
    const { label, kind, window: win, role } = entry;
    const bridgeWindow = role === 'main' || role === 'desktop-card';
    win.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const parsed = new URL(url);
        if (ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
          void shell.openExternal(url);
        }
      } catch {
        // Ignore malformed external window requests.
      }
      return { action: 'deny' };
    });

    // CSP fetch directives do not govern a frame navigating itself (links,
    // location or meta refresh). A preview may stay within its own session only.
    const guardPreviewNavigation = (event: Electron.Event & {
      url: string; frame?: Electron.WebFrameMain | null; initiator?: Electron.WebFrameMain | null;
    }) => {
      for (const from of [event.initiator?.url, event.frame?.url]) {
        if (!from?.startsWith('flint-preview:')) continue;
        try {
          const dest = new URL(event.url);
          if (dest.protocol === 'flint-preview:' && dest.host === new URL(from).host) continue;
        } catch { /* fail closed */ }
        event.preventDefault();
        return;
      }
    };
    win.webContents.on('will-frame-navigate', guardPreviewNavigation);
    win.webContents.on('will-redirect', guardPreviewNavigation);

    if (bridgeWindow) {
      win.webContents.on('will-navigate', (event, url) => {
        if (this.isBridgeDocument(entry, url)) return;
        event.preventDefault();
        try {
          if (ALLOWED_EXTERNAL_NAVIGATE_PROTOCOLS.has(new URL(url).protocol)) void shell.openExternal(url);
        } catch {
          // Ignore malformed external navigation requests.
        }
      });
      win.webContents.on('will-redirect', event => {
        if (event.isMainFrame && !this.isBridgeDocument(entry, event.url)) event.preventDefault();
      });
    }

    let resizeTimer: NodeJS.Timeout | null = null;
    win.on('resize', () => {
      if (resizeTimer) return;
      const coalesceMs = resolveWindowFrameIntervalMs(win);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        if (bridgeWindow && !win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send(IPC_CHANNELS.WINDOW_EVENT_RESIZED);
        }
      }, coalesceMs);
    });

    win.on('focus', () => {
      if (bridgeWindow && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.WINDOW_EVENT_FOCUS, true);
      }
    });

    win.on('blur', () => {
      if (bridgeWindow && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.WINDOW_EVENT_FOCUS, false);
      }
    });

    win.on('closed', () => {
      if (resizeTimer) {
        clearTimeout(resizeTimer);
        resizeTimer = null;
      }
      const current = this.registry.get(label);
      if (current?.window === win) {
        this.registry.delete(label);
      }
      entry.cancelPipNavigation?.();
      if (kind === 'spark-pip' && current === entry) {
        this.broadcastHostEvent({ event: 'spark-pip-closed', payload: null });
      } else if (kind === 'desktop-card') {
        this.broadcastHostEvent({ event: 'desktop-card://closed', payload: { label } });
      }
    });
  }
}
