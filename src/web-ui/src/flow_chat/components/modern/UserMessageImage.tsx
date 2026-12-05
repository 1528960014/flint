import { useEffect, useState } from 'react';
import { Spinner } from '@openbitfun/ui';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { useI18n } from '@/infrastructure/i18n';
import { createLogger } from '@/shared/utils/logger';
import type { ImageDisplayData } from '../../utils/imagePayload';
import {
  getCachedImagePreviewDataUrl,
  hydrateImagePreviewDataUrl,
  resolveHydratableImageSource,
} from '../../utils/imagePreviewHydration';

const log = createLogger('UserMessageImage');

interface UserMessageImageProps {
  image: ImageDisplayData;
  onPreview: (source: string) => void;
}

export function UserMessageImage({ image, onPreview }: UserMessageImageProps) {
  const { t } = useI18n('tools');
  const { mimeType, name } = image;
  const surfaceEpoch = getActiveSurfaceScope().epoch;
  const { inlineDataUrl, hydratablePath } = resolveHydratableImageSource(image);
  const [loaded, setLoaded] = useState<{ path: string; epoch: number; source: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cachedSource = !inlineDataUrl && hydratablePath
    ? getCachedImagePreviewDataUrl(hydratablePath, surfaceEpoch)
    : undefined;
  const source = inlineDataUrl
    || cachedSource
    || (loaded && loaded.path === hydratablePath && loaded.epoch === surfaceEpoch ? loaded.source : undefined);
  const isLoading = !source && !error && Boolean(hydratablePath);

  useEffect(() => {
    let disposed = false;
    setLoaded(null);
    setError(null);
    if (!inlineDataUrl && !cachedSource && hydratablePath) {
      // Attachment paths and pasted file:// URIs belong to the runtime host.
      // Hydrate through the transport + bounded LRU cache; never render file:// URLs.
      void hydrateImagePreviewDataUrl({
        path: hydratablePath,
        mimeType,
        surfaceEpoch,
      }).then(hydratedSource => {
        if (!disposed && getActiveSurfaceScope().epoch === surfaceEpoch) {
          setLoaded({ path: hydratablePath, epoch: surfaceEpoch, source: hydratedSource });
        }
      }).catch(cause => {
        if (!disposed && getActiveSurfaceScope().epoch === surfaceEpoch) {
          log.warn('Failed to load message image', { imagePath: hydratablePath, error: cause });
          setError(String(cause));
        }
      });
    }
    return () => { disposed = true; };
  }, [inlineDataUrl, cachedSource, hydratablePath, mimeType, surfaceEpoch]);

  const failure = error ? t('editor.imageViewer.loadImageFailedWithMessage', { message: error }) : null;
  return (
    <div
      data-openbitfun-product-component="user-message-item"
      data-openbitfun-product-part="image"
      data-loading={isLoading ? 'true' : undefined}
      aria-busy={isLoading || undefined}
      className="user-message-item__image-thumb"
      onClick={event => { event.stopPropagation(); if (source && !error) onPreview(source); }}
      title={failure || name}
    >
      {failure ? <span role="alert">{failure}</span> : source ? (
        <img src={source} alt={name} onError={() => setError(name)} />
      ) : isLoading ? (
        <span className="user-message-item__image-loading" role="status" aria-label={name}>
          <Spinner size="xs" />
        </span>
      ) : <span>{name}</span>}
    </div>
  );
}
