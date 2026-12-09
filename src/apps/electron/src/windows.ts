import {
  BrowserWindow,
  net,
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
const RESIZE_COALESCE_MS = 16;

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
  IPC_CHANNELS.LOG_FORWARD, IPC_CHANNELS.OPENER_OPEN_URL, IPC_CHANNELS.WINDOW_START_DRAGGING,
  IPC_CHANNELS.WINDOW_START_RESIZE_DRAGGING, IPC_CHANNELS.WINDOW_STOP_DRAGGING,
]);

interface ManagedWindowEntry {
  label: string;
  kind: 'main' | AuxiliaryWindowKind;
  window: BrowserWindow;
  role: WindowRole;
  isDecorated: boolean;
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
  fetchFile?: (filePath: string) => Promise<Response>;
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
      revisionId.includes('..')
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
  const candidates =
    uiTrack === 'next'
      ? [
          ...(process.resourcesPath
            ? [path.join(process.resourcesPath, 'web-ui-next', 'dist', 'index.html')]
            : []),
          path.resolve(__dirname, '..', '..', '..', 'web-ui-next', 'dist', 'index.html'),
          path.resolve(__dirname, '..', '..', 'web-ui-next', 'dist', 'index.html'),
        ]
      : [
          path.join(process.resourcesPath ?? '', 'web-ui', 'dist', 'index.html'),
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
  const fallback = uiTrack === 'next' ? candidates[candidates.length - 1] : candidates[1];
  cachedDistIndexPaths.set(uiTrack, fallback);
  return fallback;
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

function defaultFetchFile(filePath: string): Promise<Response> {
  return net.fetch(pathToFileURL(filePath).toString());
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

export async function handleFlintAppProtocolRequest(
  request: Request,
  options?: ProtocolHandlerOptions,
): Promise<Response> {
  const uiTrack: UiTrack = options?.uiTrack ?? 'legacy';
  // Never allow legacy frontend-workbench revisions to hijack the next UI track.
  const allowWorkbench = uiTrack !== 'next' && Boolean(options?.allowWorkbenchRevision);
  const workbenchIndex =
    !options?.distIndexPath && allowWorkbench
      ? resolveActiveWorkbenchIndexPath(options?.env)
      : null;
  const distIndex = options?.distIndexPath ?? workbenchIndex ?? resolveRendererDistIndexPath(uiTrack);
  const distDir = path.dirname(distIndex);
  const fetchFile = options?.fetchFile ?? defaultFetchFile;

  let distIndexExists = false;
  try {
    const stat = await fsPromises.stat(distIndex);
    distIndexExists = stat.isFile();
  } catch {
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

  let relativePath = 'index.html';
  try {
    const parsed = new URL(request.url);
    const decoded = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
    if (decoded.length > 0) {
      relativePath = decoded;
    }
  } catch {
    relativePath = 'index.html';
  }

  const candidate = resolveSafeChildPath(distDir, relativePath);
  if (!candidate) {
    return new Response('Forbidden', { status: 403 });
  }

  try {
    const stat = await fsPromises.stat(candidate);
    if (stat.isFile()) {
      return await fetchFile(candidate);
    }
  } catch {
    // Fall through to SPA fallback or 404.
  }

  if (!path.extname(relativePath)) {
    return fetchFile(distIndex);
  }

  return new Response('Not Found', { status: 404 });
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
      const compiledPath = path.join(sparksRoot, sparkId, 'compiled.html');
      const sparkJsonPath = path.join(sparksRoot, sparkId, 'spark.json');
      let exists = false;
      try {
        exists = (await fsPromises.stat(compiledPath)).isFile();
      } catch {
        try {
          exists = (await fsPromises.stat(sparkJsonPath)).isFile();
        } catch {
          exists = false;
        }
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
    const sharedFile = resolveSafeChildPath(sharedDir, fileName);
    if (!sharedFile) {
      return new Response('Forbidden', { status: 403 });
    }
    try {
      const content = await fsPromises.readFile(sharedFile);
      return new Response(method === 'HEAD' ? null : content, {
        status: 200,
        headers: {
          'content-type': mimeTypeForPath(sharedFile),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'cross-origin-resource-policy': 'cross-origin',
        },
      });
    } catch {
      return new Response('Not Found', { status: 404 });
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
    const assetsRoot = path.join(sparksRoot, sparkId, 'assets');
    const target = resolveSafeChildPath(assetsRoot, decodedRel);
    if (!target) {
      return new Response('Forbidden', { status: 403 });
    }
    try {
      const stat = await fsPromises.lstat(target);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return new Response('Not Found', { status: 404 });
      }
      const bytes = method === 'HEAD' ? null : await fsPromises.readFile(target);
      return new Response(bytes, {
        status: 200,
        headers: {
          'content-type': mimeTypeForPath(target),
          'content-security-policy': "default-src 'none'; sandbox",
          'cross-origin-resource-policy': 'cross-origin',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        },
      });
    } catch {
      return new Response('Not Found', { status: 404 });
    }
  }

  if (pathname === '/' || pathname === '/index.html' || pathname === '') {
    let html: string | null = null;
    const compiledPath = path.join(sparksRoot, sparkId, 'compiled.html');
    try {
      const raw = await fsPromises.readFile(compiledPath, 'utf8');
      if (raw.length > 0) html = raw;
    } catch {
      // Try daemon-managed spark.json next.
    }

    if (html === null) {
      const sparkJsonPath = path.join(sparksRoot, sparkId, 'spark.json');
      try {
        const rawJson = await fsPromises.readFile(sparkJsonPath, 'utf8');
        const parsedJson = JSON.parse(rawJson) as {
          compiled_html?: unknown;
          compiledHtml?: unknown;
        };
        const candidate = parsedJson.compiled_html ?? parsedJson.compiledHtml;
        if (typeof candidate === 'string' && candidate.length > 0) {
          html = candidate;
        }
      } catch {
        // Fallback to daemon RPC below if configured.
      }
    }

    if (html === null && options?.daemonInvoke) {
      try {
        const record = await options.daemonInvoke<{
          compiled_html?: unknown;
          compiledHtml?: unknown;
        }>('flint_spark_get', { request: { sparkId } });
        const candidate = record?.compiled_html ?? record?.compiledHtml;
        if (typeof candidate === 'string' && candidate.length > 0) {
          html = candidate;
        }
      } catch {
        html = null;
      }
    }

    if (html === null) {
      return new Response('Spark not found', { status: 404 });
    }

    const csp = [
      "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
      "img-src 'self' data: blob: https: http:",
      "media-src 'self' data: blob: https: http:",
      "font-src 'self' data:",
      "style-src 'self' 'unsafe-inline' data:",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:",
      "connect-src 'self' data: blob: https: http: ws: wss:",
      `frame-ancestors ${buildFrameAncestors()}`,
    ].join('; ');

    return new Response(method === 'HEAD' ? null : html, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': csp,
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
    metadata?: { mimeType?: string };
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
        metadataOnly: false,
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

  const csp = [
    "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
    "img-src 'self' data: blob: https: http:",
    "media-src 'self' data: blob: https: http:",
    "font-src 'self' data: https: http:",
    "style-src 'self' 'unsafe-inline' data: https: http:",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:",
    "connect-src 'self' data: blob: https: http: ws: wss:",
    `frame-ancestors ${buildFrameAncestors()}`,
  ].join('; ');

  return new Response(body, {
    status: 200,
    headers: {
      'content-type': contentType,
      'content-security-policy': csp,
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

  protocol.handle(FLINT_APP_SCHEME, request => handleFlintAppProtocolRequest(request, options));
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

  openAuxiliaryWindow(options: OpenAuxiliaryWindowPayload): WindowSummaryPayload {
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
        if (validatedUrl) {
          void win.loadURL(validatedUrl);
        } else if (options.query) {
          this.loadRenderer(win, options.query);
        }
        if (options.corner) {
          positionWindowAtCorner(win, options.corner);
        } else if (typeof options.x === 'number' && typeof options.y === 'number') {
          win.setPosition(Math.round(options.x), Math.round(options.y));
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
        } else if (kind === 'spark-pip' && options.x === undefined && options.y === undefined) {
          positionWindowAtCorner(win, 'br');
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
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        if (bridgeWindow && !win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send(IPC_CHANNELS.WINDOW_EVENT_RESIZED);
        }
      }, RESIZE_COALESCE_MS);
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
      if (kind === 'spark-pip') {
        this.broadcastHostEvent({ event: 'spark-pip-closed', payload: null });
      } else if (kind === 'desktop-card') {
        this.broadcastHostEvent({ event: 'desktop-card://closed', payload: { label } });
      }
    });
  }
}
