import { useEffect, useState } from 'react';
import { Icon, Spinner } from '@openbitfun/ui';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { i18nService, useI18n } from '@/infrastructure/i18n';
import { ImageLightbox } from '@/shared/ui/ImageLightbox';
import type { ImageContext } from '@/types/context';
import {
  getCachedImagePreviewDataUrl,
  hydrateImagePreviewDataUrl,
  resolveHydratableImageSource,
} from '../utils/imagePreviewHydration';

export function ChatInputImagePreview({ image, surfaceEpoch }: {
  image: ImageContext;
  surfaceEpoch: number;
}) {
  const { t } = useI18n('tools');
  const {
    inlineDataUrl: embedded,
    inlineThumbnailUrl: thumbnailUrl,
    hydratablePath: path,
  } = resolveHydratableImageSource(image);
  const [loaded, setLoaded] = useState<{ imageId: string; path: string; epoch: number; source: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewRequest, setPreviewRequest] = useState<{ imageId: string; path?: string; epoch: number } | null>(null);
  const previewRequested = previewRequest?.imageId === image.id
    && previewRequest.path === path && previewRequest.epoch === surfaceEpoch;
  const cachedSource = !embedded && path ? getCachedImagePreviewDataUrl(path, surfaceEpoch) : undefined;
  const originalSource = embedded
    || cachedSource
    || (loaded?.imageId === image.id && loaded.path === path && loaded.epoch === surfaceEpoch
      ? loaded.source
      : undefined);
  const source = thumbnailUrl || originalSource;
  // Legacy attachments may carry only a thumbnail. Prefer original bytes or a
  // host read whenever available; the chip's 200px JPEG is not a full preview.
  const previewSource = originalSource || (!path ? thumbnailUrl : undefined);
  const isHydratingThumbnail = !source && !error && Boolean(path);
  const isHydratingPreview = previewRequested && !previewSource && !error && Boolean(path);

  useEffect(() => {
    setError(null);
    setPreviewRequest(null);
  }, [embedded, path, image.id, surfaceEpoch]);

  useEffect(() => {
    let cancelled = false;
    if (!originalSource && path && (!thumbnailUrl || previewRequested)) {
      // Paths and file:// URIs belong to the runtime host, just like sent-message attachments.
      // Read through the transport + LRU hydration cache; never render raw file:// URLs.
      void hydrateImagePreviewDataUrl({
        path,
        mimeType: image.mimeType,
        surfaceEpoch,
      }).then(hydratedSource => {
        if (!cancelled && getActiveSurfaceScope().epoch === surfaceEpoch) {
          setLoaded({
            imageId: image.id,
            path,
            epoch: surfaceEpoch,
            source: hydratedSource,
          });
        }
      }).catch(cause => {
        if (!cancelled && getActiveSurfaceScope().epoch === surfaceEpoch) {
          setError(String(cause));
        }
      });
    }
    return () => { cancelled = true; };
  }, [originalSource, path, image.id, image.mimeType, thumbnailUrl, previewRequested, surfaceEpoch]);

  return source && !error ? (
    <>
      <button
        type="button"
        className="openbitfun-chat-input__image-chip-preview"
        aria-label={i18nService.t('components:imageLightbox.label')}
        aria-busy={isHydratingPreview || undefined}
        data-hydrating={isHydratingPreview ? 'true' : undefined}
        onClick={() => setPreviewRequest({ imageId: image.id, path, epoch: surfaceEpoch })}
      >
        <img className="openbitfun-chat-input__image-chip-thumb"
          data-openbitfun-component="chat-input" data-openbitfun-part="imagePreview"
          src={source} alt={image.imageName} onError={() => setError(image.imageName)} />
      </button>
      <ImageLightbox
        image={previewRequested && previewSource ? { source: previewSource, alt: image.imageName } : null}
        onClose={() => setPreviewRequest(null)}
      />
    </>
  ) : (
    <div className="openbitfun-chat-input__image-chip-thumb openbitfun-chat-input__image-chip-thumb--placeholder"
      data-openbitfun-component="chat-input" data-openbitfun-part="imagePreview"
      data-loading={isHydratingThumbnail ? 'true' : undefined}
      aria-busy={isHydratingThumbnail || undefined}
      role={error ? 'img' : undefined}
      aria-label={error ? t('editor.imageViewer.loadImageFailedWithMessage', { message: error }) : undefined}
      title={error ? t('editor.imageViewer.loadImageFailedWithMessage', { message: error }) : image.imageName}>
      {isHydratingThumbnail ? <Spinner size="xs" /> : <Icon name="image" size="sm" />}
    </div>
  );
}
