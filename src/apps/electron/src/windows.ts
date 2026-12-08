import {
  BrowserWindow,
  net,
  protocol,
  screen,
  shell,
  type BrowserWindowConstructorOptions,
} from 'electron';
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

let flintProtocolsRegistered = false;

const cachedAppIconPaths = new Map<NodeJS.Platform, string | undefined>();
let cachedDistIndexPath: string | null = null;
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

interface ManagedWindowEntry {
  label: string;
  kind: 'main' | AuxiliaryWindowKind;
  window: BrowserWindow;
  isInternalOrigin: boolean;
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
  env?: NodeJS.ProcessEnv;
  fetchFile?: (filePath: string) => Promise<Response>;
}

export function resetWindowCachesForTests(): void {
  cachedAppIconPaths.clear();
  cachedDistIndexPath = null;
  cachedSharedSparkUiDir = undefined;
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

/**
 * Returns true ONLY for Flint-controlled internal origins (`flint://`, `spark://`,
 * `flint-preview://`, or the configured dev `FLINT_RENDERER_URL` origin).
 * External `http:` / `https:` URLs return `false` and must never receive preload
 * scripts or host event broadcasts.
 */
export function isInternalWindowUrl(
  rawUrl: string,
  devRendererUrl: string | undefined = process.env.FLINT_RENDERER_URL,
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

  if (devRendererUrl) {
    try {
      const devParsed = new URL(devRendererUrl);
      if (parsed.origin === devParsed.origin) {
        return true;
      }
    } catch {
      // Ignore malformed FLINT_RENDERER_URL.
    }
  }

  return false;
}

function normalizeQueryString(query?: string): string {
  if (!query) return '';
  const trimmed = query.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('?') ? trimmed : `?${trimmed}`;
}

export function resolveRendererDistIndexPath(): string {
  if (cachedDistIndexPath) {
    return cachedDistIndexPath;
  }
  const candidates = [
    path.join(process.resourcesPath ?? '', 'web-ui', 'dist', 'index.html'),
    path.resolve(__dirname, '..', '..', '..', '..', 'dist', 'index.html'),
    path.resolve(__dirname, '..', '..', '..', 'web-ui', 'dist', 'index.html'),
    path.resolve(__dirname, '..', '..', 'web-ui', 'dist', 'index.html'),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      cachedDistIndexPath = candidate;
      return candidate;
    }
  }
  cachedDistIndexPath = candidates[1];
  return cachedDistIndexPath;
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
  ];
  const devUrl = process.env.FLINT_RENDERER_URL;
  if (devUrl) {
    try {
      origins.push(new URL(devUrl).origin);
    } catch {
      // Ignore invalid dev URL.
    }
  }
  return origins.join(' ');
}

function defaultFetchFile(filePath: string): Promise<Response> {
  return net.fetch(pathToFileURL(filePath).toString());
}

export async function handleFlintAppProtocolRequest(
  request: Request,
  options?: ProtocolHandlerOptions,
): Promise<Response> {
  const workbenchIndex =
    !options?.distIndexPath && options?.allowWorkbenchRevision
      ? resolveActiveWorkbenchIndexPath(options.env)
      : null;
  const distIndex = options?.distIndexPath ?? workbenchIndex ?? resolveRendererDistIndexPath();
  const distDir = path.dirname(distIndex);
  const fetchFile = options?.fetchFile ?? defaultFetchFile;

  let distIndexExists = false;
  try {
    const stat = await fsPromises.stat(distIndex);
    distIndexExists = stat.isFile();
  } catch {
    distIndexExists = false;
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

  constructor(preloadPath: string = path.join(__dirname, 'preload.js')) {
    this.preloadPath = preloadPath;
  }

  registerMainWindow(win: BrowserWindow, isDecorated: boolean = false): void {
    this.registry.set(MAIN_WINDOW_LABEL, {
      label: MAIN_WINDOW_LABEL,
      kind: 'main',
      window: win,
      isInternalOrigin: true,
      isDecorated,
    });
    this.attachCommonWindowEvents(MAIN_WINDOW_LABEL, 'main', win, true);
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

  getLabelForWindow(win: BrowserWindow): string {
    for (const [label, entry] of this.registry.entries()) {
      if (entry.window === win) {
        return label;
      }
    }
    return MAIN_WINDOW_LABEL;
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

  broadcastHostEvent(envelope: HostEventEnvelope): void {
    for (const entry of this.registry.values()) {
      const { window: win, isInternalOrigin } = entry;
      if (isInternalOrigin && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.TRANSPORT_EVENT, envelope);
      }
    }
  }

  sendHostEventTo(target: string, envelope: HostEventEnvelope): void {
    const entry = this.registry.get(target);
    if (entry && !entry.window.isDestroyed()) {
      if (entry.isInternalOrigin && !entry.window.webContents.isDestroyed()) {
        entry.window.webContents.send(IPC_CHANNELS.TRANSPORT_EVENT, envelope);
      }
      return;
    }
    this.broadcastHostEvent(envelope);
  }

  loadRenderer(win: BrowserWindow, query?: string): string {
    const normalizedQuery = normalizeQueryString(query);
    const devUrl = process.env.FLINT_RENDERER_URL;
    if (devUrl) {
      const target = new URL(devUrl);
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

    const distIndex = resolveRendererDistIndexPath();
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
    const isInternalOrigin = validatedUrl ? isInternalWindowUrl(validatedUrl) : true;

    const existing = this.registry.get(label);
    if (existing && !existing.window.isDestroyed()) {
      if (existing.isInternalOrigin !== isInternalOrigin) {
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

    const constructorOptions = this.buildWindowOptions(label, kind, options, isInternalOrigin);
    const win = new BrowserWindow(constructorOptions);

    if (kind === 'spark-pip' || options.alwaysOnTop) {
      win.setAlwaysOnTop(true, 'floating');
    }

    const entry: ManagedWindowEntry = {
      label,
      kind,
      window: win,
      isInternalOrigin,
      isDecorated: constructorOptions.frame !== false,
    };
    this.registry.set(label, entry);
    this.attachCommonWindowEvents(label, kind, win, isInternalOrigin);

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
    isInternalOrigin: boolean = options.url ? isInternalWindowUrl(options.url) : true,
  ): BrowserWindowConstructorOptions {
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
        ...(isInternalOrigin
          ? {
              preload: this.preloadPath,
              additionalArguments: [`--flint-window-label=${label}`],
            }
          : {}),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    };
  }

  private attachCommonWindowEvents(
    label: string,
    kind: 'main' | AuxiliaryWindowKind,
    win: BrowserWindow,
    isInternalOrigin: boolean,
  ): void {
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

    if (isInternalOrigin) {
      win.webContents.on('will-navigate', (event, url) => {
        if (isInternalWindowUrl(url)) {
          return;
        }
        event.preventDefault();
        try {
          const parsed = new URL(url);
          if (ALLOWED_EXTERNAL_NAVIGATE_PROTOCOLS.has(parsed.protocol)) {
            void shell.openExternal(url);
          }
        } catch {
          // Ignore malformed external navigation requests.
        }
      });
    }

    let resizeTimer: NodeJS.Timeout | null = null;
    win.on('resize', () => {
      if (resizeTimer) return;
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send(IPC_CHANNELS.WINDOW_EVENT_RESIZED);
        }
      }, RESIZE_COALESCE_MS);
    });

    win.on('focus', () => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.WINDOW_EVENT_FOCUS, true);
      }
    });

    win.on('blur', () => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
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
