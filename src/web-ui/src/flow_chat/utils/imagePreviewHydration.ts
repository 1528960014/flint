import { onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { workspaceAPI } from '@/infrastructure/api/service-api/WorkspaceAPI';
import { getMimeTypeFromFilename } from './imageUtils';

export const DEFAULT_IMAGE_PREVIEW_CACHE_MAX_ENTRIES = 64;
export const DEFAULT_IMAGE_PREVIEW_CACHE_MAX_BYTES = 32 * 1024 * 1024;

interface CacheEntry {
  dataUrl: string;
  byteLength: number;
}

export interface ImagePreviewHydrationOptions {
  path: string;
  mimeType?: string;
  surfaceEpoch: number;
  readFileBase64?: (path: string) => Promise<string>;
}

export interface ResolvedHydratableImageSource {
  inlineDataUrl?: string;
  inlineThumbnailUrl?: string;
  hydratablePath?: string;
}

export function isInlineImageDataUrl(value: string | undefined): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  return /^data:image\//i.test(trimmed) || /^blob:/i.test(trimmed);
}

export function isFileUriImageSource(value: string | undefined): boolean {
  return typeof value === 'string' && /^file:/i.test(value.trim());
}

/**
 * Normalizes a local filesystem path or `file://` URI into a clean host path
 * suitable for `workspaceAPI.readFileContent(path, 'base64')`.
 */
export function normalizeHydratableImagePath(rawPath: string | undefined): string {
  if (typeof rawPath !== 'string') {
    return '';
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return '';
  }

  if (!isFileUriImageSource(trimmed)) {
    return trimmed;
  }

  let normalized = trimmed.replace(/^file:\/\//i, '');
  if (normalized === trimmed) {
    normalized = trimmed.replace(/^file:/i, '');
  }
  // Strip optional `localhost` authority on `file://localhost/...`
  if (/^localhost\//i.test(normalized)) {
    normalized = normalized.slice('localhost'.length);
  }
  // Collapse leading slashes before a Windows drive letter (`///C:/foo` -> `C:/foo`).
  if (/^\/+[A-Za-z]:[\\/]/.test(normalized)) {
    normalized = normalized.replace(/^\/+/, '');
  }

  try {
    return decodeURIComponent(normalized);
  } catch {
    return normalized;
  }
}

/**
 * Separates safe inline `data:`/`blob:` URLs from path-only or `file://` references
 * that must be hydrated on demand through the file-read API.
 */
export function resolveHydratableImageSource(input: {
  dataUrl?: string;
  thumbnailUrl?: string;
  imagePath?: string;
}): ResolvedHydratableImageSource {
  const inlineDataUrl = isInlineImageDataUrl(input.dataUrl) ? input.dataUrl.trim() : undefined;
  const inlineThumbnailUrl = isInlineImageDataUrl(input.thumbnailUrl)
    ? input.thumbnailUrl.trim()
    : undefined;

  let hydratablePath = normalizeHydratableImagePath(input.imagePath);
  if (!hydratablePath && isFileUriImageSource(input.dataUrl)) {
    hydratablePath = normalizeHydratableImagePath(input.dataUrl);
  }
  if (!hydratablePath && isFileUriImageSource(input.thumbnailUrl)) {
    hydratablePath = normalizeHydratableImagePath(input.thumbnailUrl);
  }

  return {
    inlineDataUrl,
    inlineThumbnailUrl,
    hydratablePath: hydratablePath || undefined,
  };
}

function decodeBase64Prefix(base64: string, maxBytes = 64): Uint8Array | null {
  const cleaned = base64.replace(/\s+/g, '');
  if (cleaned.length < 4) {
    return null;
  }
  const charCount = Math.min(cleaned.length, Math.ceil((maxBytes * 4) / 3));
  const alignedCount = charCount - (charCount % 4);
  if (alignedCount < 4) {
    return null;
  }
  const slice = cleaned.slice(0, alignedCount);
  try {
    const binary = globalThis.atob(slice);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Sniffs common raster/vector image MIME types from magic bytes at the start
 * of a base64 payload. Returns `null` when bytes are unrecognized so callers
 * can fall back to explicit `mimeType` or filename extension.
 */
export function sniffImageMimeTypeFromBase64(base64: string): string | null {
  const bytes = decodeBase64Prefix(base64, 64);
  if (!bytes || bytes.length < 3) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // GIF87a / GIF89a
  if (
    bytes.length >= 6
    && bytes[0] === 0x47
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39)
    && bytes[5] === 0x61
  ) {
    return 'image/gif';
  }

  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12
    && bytes[0] === 0x52
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x46
    && bytes[8] === 0x57
    && bytes[9] === 0x45
    && bytes[10] === 0x42
    && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp';
  }

  // ICO: 00 00 01 00
  if (
    bytes.length >= 4
    && bytes[0] === 0x00
    && bytes[1] === 0x00
    && bytes[2] === 0x01
    && bytes[3] === 0x00
  ) {
    return 'image/x-icon';
  }

  // AVIF: ....ftypavif / ....ftypavis
  if (
    bytes.length >= 12
    && bytes[4] === 0x66
    && bytes[5] === 0x74
    && bytes[6] === 0x79
    && bytes[7] === 0x70
    && bytes[8] === 0x61
    && bytes[9] === 0x76
    && bytes[10] === 0x69
    && (bytes[11] === 0x66 || bytes[11] === 0x73)
  ) {
    return 'image/avif';
  }

  // SVG: leading `<svg` or `<?xml` (after optional UTF-8 BOM & ASCII whitespace)
  let offset = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    offset = 3;
  }
  const headText = String.fromCharCode(...bytes.slice(offset)).trimStart().toLowerCase();
  if (headText.startsWith('<svg') || headText.startsWith('<?xml')) {
    return 'image/svg+xml';
  }

  return null;
}

function resolveMimeType(base64: string, path: string, explicitMimeType?: string): string {
  const sniffed = sniffImageMimeTypeFromBase64(base64);
  if (sniffed) {
    return sniffed;
  }
  const explicit = explicitMimeType?.trim();
  if (explicit && /^image\//i.test(explicit)) {
    return explicit;
  }
  return getMimeTypeFromFilename(path);
}

export class ImagePreviewHydrationCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<string>>();
  private totalBytes = 0;

  constructor(
    maxEntries = DEFAULT_IMAGE_PREVIEW_CACHE_MAX_ENTRIES,
    maxBytes = DEFAULT_IMAGE_PREVIEW_CACHE_MAX_BYTES,
  ) {
    this.maxEntries = Math.max(1, maxEntries);
    this.maxBytes = Math.max(1, maxBytes);
  }

  private buildKey(path: string, surfaceEpoch: number): string {
    return `${surfaceEpoch}:${normalizeHydratableImagePath(path)}`;
  }

  public get(path: string, surfaceEpoch: number): string | undefined {
    const key = this.buildKey(path, surfaceEpoch);
    const existing = this.entries.get(key);
    if (!existing) {
      return undefined;
    }
    // Refresh recency for LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing.dataUrl;
  }

  public set(path: string, surfaceEpoch: number, dataUrl: string): void {
    const key = this.buildKey(path, surfaceEpoch);
    const byteLength = dataUrl.length;
    if (byteLength > this.maxBytes) {
      return;
    }

    const previous = this.entries.get(key);
    if (previous) {
      this.totalBytes -= previous.byteLength;
      this.entries.delete(key);
    }

    this.entries.set(key, { dataUrl, byteLength });
    this.totalBytes += byteLength;

    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.totalBytes -= oldest.byteLength;
      }
    }
  }

  public hydrate(options: ImagePreviewHydrationOptions): Promise<string> {
    const normalizedPath = normalizeHydratableImagePath(options.path);
    if (!normalizedPath) {
      return Promise.reject(new Error('Image path is empty'));
    }

    const cached = this.get(normalizedPath, options.surfaceEpoch);
    if (cached) {
      return Promise.resolve(cached);
    }

    const key = this.buildKey(normalizedPath, options.surfaceEpoch);
    const pending = this.inflight.get(key);
    if (pending) {
      return pending;
    }

    const reader = options.readFileBase64 ?? ((targetPath: string) => workspaceAPI.readFileContent(targetPath, 'base64'));
    const promise = Promise.resolve()
      .then(() => reader(normalizedPath))
      .then((base64Content) => {
        const mime = resolveMimeType(base64Content, normalizedPath, options.mimeType);
        const dataUrl = `data:${mime};base64,${base64Content}`;
        // A clear (or a replacement read) retired this request. Its caller
        // still gets its result; the obsolete URL must not regain residency.
        if (this.inflight.get(key) === promise) this.set(normalizedPath, options.surfaceEpoch, dataUrl);
        return dataUrl;
      })
      .finally(() => {
        if (this.inflight.get(key) === promise) {
          this.inflight.delete(key);
        }
      });

    this.inflight.set(key, promise);
    return promise;
  }

  public clear(): void {
    this.entries.clear();
    this.inflight.clear();
    this.totalBytes = 0;
  }

  public get size(): number {
    return this.entries.size;
  }

  public get bytes(): number {
    return this.totalBytes;
  }
}

const defaultImagePreviewCache = new ImagePreviewHydrationCache();
// Keys include the activation epoch: old previews become unreachable to all
// future lookups on a switch, even when returning to the same device.
const stopPreviewReset = onSurfaceActivated(() => defaultImagePreviewCache.clear());
if (import.meta.hot) import.meta.hot.dispose(stopPreviewReset);

export function getCachedImagePreviewDataUrl(path: string, surfaceEpoch: number): string | undefined {
  return defaultImagePreviewCache.get(path, surfaceEpoch);
}

export function hydrateImagePreviewDataUrl(options: ImagePreviewHydrationOptions): Promise<string> {
  return defaultImagePreviewCache.hydrate(options);
}

export function clearImagePreviewCache(): void {
  defaultImagePreviewCache.clear();
}
