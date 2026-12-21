import type { ResourceFileAccess } from '@/infrastructure/api/ResourceFileContext';
import { getActiveSurfaceId, getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
/**
 * Async local image loader.
 * After Markdown render, resolves images marked with `data-local-image`.
 */

import { getMimeType } from './rehype-local-images';
import { createLogger } from '@/shared/utils/logger';
import { i18nService } from '@/infrastructure/i18n';

const log = createLogger('loadLocalImages');
const MAX_LOCAL_IMAGE_CACHE_ENTRIES = 64;
const MAX_LOCAL_IMAGE_CACHE_CHARS = 24 * 1024 * 1024;
const localImageDataUrlCache = new Map<string, string>();
let localImageDataUrlCacheChars = 0;
const localImageRequestCache = new Map<string, Promise<string>>();

function setCachedLocalImageDataUrl(key: string, dataUrl: string): void {
  const existing = localImageDataUrlCache.get(key);
  if (existing !== undefined) {
    localImageDataUrlCacheChars -= existing.length;
    localImageDataUrlCache.delete(key);
  }
  // Avoid caching a single giant image larger than the entire cache budget.
  if (dataUrl.length > MAX_LOCAL_IMAGE_CACHE_CHARS) {
    return;
  }
  localImageDataUrlCache.set(key, dataUrl);
  localImageDataUrlCacheChars += dataUrl.length;
  while (
    localImageDataUrlCache.size > MAX_LOCAL_IMAGE_CACHE_ENTRIES
    || localImageDataUrlCacheChars > MAX_LOCAL_IMAGE_CACHE_CHARS
  ) {
    const oldestKey = localImageDataUrlCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestVal = localImageDataUrlCache.get(oldestKey);
    localImageDataUrlCache.delete(oldestKey);
    if (oldestVal !== undefined) {
      localImageDataUrlCacheChars -= oldestVal.length;
    }
  }
}

function markLocalImageLoaded(img: HTMLImageElement, dataUrl: string): void {
  if (img.src !== dataUrl) {
    img.src = dataUrl;
  }

  img.classList.remove('local-image-loading', 'local-image-error');
  img.classList.add('local-image-loaded');
  img.removeAttribute('data-local-image');
  img.removeAttribute('data-local-path');
}

function imageKey(path: string, access?: ResourceFileAccess | null): string {
  return JSON.stringify([access?.scope.surfaceId ?? getActiveSurfaceId(), access?.scope.remoteConnectionId ?? '', path]);
}

async function getLocalImageDataUrl(localPath: string, access?: ResourceFileAccess | null): Promise<string> {
  const key = imageKey(localPath, access);
  const surface = getActiveSurfaceScope();
  const cachedDataUrl = localImageDataUrlCache.get(key);
  if (cachedDataUrl) {
    // Refresh LRU recency.
    localImageDataUrlCache.delete(key);
    localImageDataUrlCache.set(key, cachedDataUrl);
    return cachedDataUrl;
  }

  const pendingRequest = localImageRequestCache.get(key);
  if (pendingRequest) {
    return pendingRequest;
  }

  const request = (async () => {
    const { workspaceAPI } = await import('@/infrastructure/api');
    surface.assertCurrent('read markdown image');
    const base64Content = await (access?.files ?? workspaceAPI).readFileContent(localPath, 'base64');
    surface.assertCurrent('read markdown image');
    const mimeType = getMimeType(localPath);
    const dataUrl = `data:${mimeType};base64,${base64Content}`;

    setCachedLocalImageDataUrl(key, dataUrl);
    localImageRequestCache.delete(key);

    return dataUrl;
  })().catch((error) => {
    localImageRequestCache.delete(key);
    throw error;
  });

  localImageRequestCache.set(key, request);
  return request;
}

export function getCachedLocalImageDataUrl(localPath: string, access?: ResourceFileAccess | null): string | undefined {
  return localImageDataUrlCache.get(imageKey(localPath, access));
}

/**
 * Load all images marked as local images inside the container.
 * @param container Container holding image elements.
 */
export async function loadLocalImages(container: HTMLElement, access?: ResourceFileAccess | null): Promise<void> {
  const localImages = container.querySelectorAll<HTMLImageElement>('img[data-local-image="true"]');
  
  if (localImages.length === 0) {
    return;
  }
  
  const loadPromises = Array.from(localImages).map(async (img) => {
    const localPath = img.getAttribute('data-local-path');
    
    if (!localPath) {
      log.warn('Image missing data-local-path attribute');
      return;
    }
    
    try {
      const dataUrl = await getLocalImageDataUrl(localPath, access);
      // The same image element may now point at another source.
      if (img.getAttribute('data-local-path') !== localPath) return;
      markLocalImageLoaded(img, dataUrl);
    } catch (error) {
      if (img.getAttribute('data-local-path') !== localPath) return;
      log.error('Failed to load local image', { path: localPath, error });
      
      img.classList.remove('local-image-loading');
      img.classList.add('local-image-error');
      
      const originalSrc = img.getAttribute('data-original-src') || localPath;
      img.alt = i18nService.t('tools:editor.meditor.localImageAltLoadFailedWithSrc', { src: originalSrc });
      img.title = i18nService.t('tools:editor.meditor.localImageTitleUnableToLoadWithPath', { path: localPath });
    }
  });
  
  await Promise.allSettled(loadPromises);
}
