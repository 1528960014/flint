import { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog, DialogClose, Icon } from '@openbitfun/ui';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import { useI18n } from '@/infrastructure/i18n';
import { notificationService } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { ImageLightboxCopyButton } from './ImageLightboxCopy';
import { useImageLightboxCopy } from './useImageLightboxCopy';
import './ImageLightbox.scss';

const log = createLogger('ImageLightbox');

export interface ImageLightboxItem {
  /** Image bytes or URL already resolved by the owning surface. */
  source: string;
  alt?: string;
}

export interface ImageLightboxState extends ImageLightboxItem {
  /**
   * Ordered set the previewed image belongs to. Present for images rendered in
   * a Markdown gallery, which enables arrow navigation and the position badge.
   */
  gallery?: ImageLightboxItem[];
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.5;

function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(zoom * 100) / 100));
}

function extensionFor(mimeType: string): string {
  const subtype = mimeType.split('/')[1]?.split('+')[0]?.toLowerCase();
  if (!subtype) return 'png';
  return subtype === 'jpeg' ? 'jpg' : subtype.replace(/[^a-z0-9]/g, '') || 'png';
}

function fileNameFor(item: ImageLightboxItem, mimeType: string): string {
  const slug = (item.alt ?? 'image')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${slug || 'image'}.${extensionFor(mimeType)}`;
}

/**
 * The resolved bytes may live behind a data URL, a local asset URL or a remote
 * host, so fetch once and hand the browser a same-origin blob download instead
 * of navigation to a URL the webview cannot own.
 */
async function saveImage(item: ImageLightboxItem): Promise<void> {
  const response = await fetch(item.source);
  if (!response.ok) throw new Error(`Image request failed with status ${response.status}`);
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = fileNameFor(item, blob.type);
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
}

function ImageLightboxDialog({ image, onClose }: {
  image: ImageLightboxState;
  onClose: () => void;
}) {
  const { t } = useI18n('components');
  const items = image.gallery && image.gallery.length > 1
    ? image.gallery
    : [{ source: image.source, alt: image.alt }];
  // Navigation is pinned by source rather than by index: a re-render with a
  // refreshed source list must not silently jump to a different image.
  const [pinnedSource, setPinnedSource] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null);

  const baseIndex = Math.max(0, items.findIndex(item => item.source === image.source));
  const pinnedIndex = pinnedSource ? items.findIndex(item => item.source === pinnedSource) : -1;
  const index = pinnedIndex >= 0 && pinnedIndex < items.length ? pinnedIndex : baseIndex;
  const item = items[index] ?? { source: image.source, alt: image.alt };
  const hasGallery = items.length > 1;
  const imageCopy = useImageLightboxCopy(item.source);

  const goTo = useCallback((nextIndex: number) => {
    const next = items[(nextIndex + items.length) % items.length];
    if (!next) return;
    setPinnedSource(next.source);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [items]);

  const zoomTo = useCallback((next: number) => {
    const value = clampZoom(next);
    setZoom(value);
    if (value === 1) setPan({ x: 0, y: 0 });
  }, []);

  const resetZoom = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const toggleZoom = useCallback(() => {
    if (zoom > 1) {
      resetZoom();
    } else {
      setZoom(2);
    }
  }, [resetZoom, zoom]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'ArrowLeft' && hasGallery) {
        event.preventDefault();
        goTo(index - 1);
      } else if (event.key === 'ArrowRight' && hasGallery) {
        event.preventDefault();
        goTo(index + 1);
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        zoomTo(zoom + ZOOM_STEP);
      } else if (event.key === '-') {
        event.preventDefault();
        zoomTo(zoom - ZOOM_STEP);
      } else if (event.key === '0') {
        event.preventDefault();
        resetZoom();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [goTo, hasGallery, index, resetZoom, zoom, zoomTo]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    // React attaches wheel listeners passively; the preview needs to own the
    // gesture so the transcript behind the scrim never scrolls.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      zoomTo(zoom * Math.exp(-event.deltaY * 0.0015));
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [zoom, zoomTo]);

  const startPan = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (zoom <= 1) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: pan.x,
      originY: pan.y,
    };
    setDragging(true);
  }, [pan.x, pan.y, zoom]);

  const movePan = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const limit = (stageRef.current?.getBoundingClientRect().width ?? 0) * (zoom - 1) / 2;
    const clampAxis = (value: number) => limit > 0
      ? Math.min(limit, Math.max(-limit, value))
      : value;
    setPan({
      x: clampAxis(drag.originX + (event.clientX - drag.startX)),
      y: clampAxis(drag.originY + (event.clientY - drag.startY)),
    });
  }, [zoom]);

  const endPan = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
  }, []);

  const save = useCallback(() => {
    void saveImage(item).catch(error => {
      log.warn('Failed to save image', { error: String(error) });
      notificationService.error(t('imageLightbox.saveFailed'), { duration: 4000 });
    });
  }, [item, t]);

  const label = item.alt || t('imageLightbox.label');

  return (
    <Dialog
      open
      aria-label={label}
      onOpenChange={onClose}
      portalTarget={getAppearanceOverlayHost()}
      className="image-lightbox-surface"
      overlayProps={{
        className: 'image-lightbox',
        'data-openbitfun-native-webview-occlusion': true,
      }}
      autoFocus={false}
      restoreFocus={false}
      trapFocus={false}
      preventScroll={false}
      closeOnPointerOutside={false}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    >
      {imageCopy.canCopy && (
        <ImageLightboxCopyButton
          className="image-lightbox-copy"
          copied={imageCopy.copied}
          onCopy={() => { void imageCopy.copy(); }}
        />
      )}
      <DialogClose className="image-lightbox-close" icon={<Icon name="xmark" size="lg" style={{ width: 20, height: 20 }} />} />
      <div
        ref={stageRef}
        className="image-lightbox-stage"
        data-openbitfun-component="image-lightbox"
        data-openbitfun-part="stage"
        data-zoomed={zoom > 1 ? 'true' : undefined}
        data-dragging={dragging ? 'true' : undefined}
        onPointerDown={startPan}
        onPointerMove={movePan}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onDoubleClick={toggleZoom}
      >
        <img
          src={item.source}
          onContextMenu={imageCopy.onContextMenu}
          alt={item.alt ?? ''}
          draggable={false}
          style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})` }}
          data-openbitfun-component="image-lightbox"
          data-openbitfun-part="image"
        />
      </div>
      {hasGallery && (
        <>
          <button
            type="button"
            className="image-lightbox-nav image-lightbox-nav--previous"
            data-openbitfun-component="image-lightbox"
            data-openbitfun-part="nav"
            aria-label={t('imageLightbox.previous')}
            title={t('imageLightbox.previous')}
            onClick={() => goTo(index - 1)}
          >
            <Icon name="arrow-left" size="md" />
          </button>
          <button
            type="button"
            className="image-lightbox-nav image-lightbox-nav--next"
            data-openbitfun-component="image-lightbox"
            data-openbitfun-part="nav"
            aria-label={t('imageLightbox.next')}
            title={t('imageLightbox.next')}
            onClick={() => goTo(index + 1)}
          >
            <Icon name="arrow-right" size="md" />
          </button>
        </>
      )}
      <div
        className="image-lightbox-toolbar"
        data-openbitfun-component="image-lightbox"
        data-openbitfun-part="toolbar"
        role="toolbar"
        aria-label={t('imageLightbox.toolbar')}
      >
        <button
          type="button"
          className="image-lightbox-control"
          aria-label={t('imageLightbox.zoomOut')}
          title={t('imageLightbox.zoomOut')}
          disabled={zoom <= MIN_ZOOM}
          onClick={() => zoomTo(zoom - ZOOM_STEP)}
        >
          −
        </button>
        <button
          type="button"
          className="image-lightbox-control image-lightbox-control--value"
          data-openbitfun-component="image-lightbox"
          data-openbitfun-part="zoomValue"
          aria-label={t('imageLightbox.resetZoom')}
          title={t('imageLightbox.resetZoom')}
          onClick={resetZoom}
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          className="image-lightbox-control"
          aria-label={t('imageLightbox.zoomIn')}
          title={t('imageLightbox.zoomIn')}
          disabled={zoom >= MAX_ZOOM}
          onClick={() => zoomTo(zoom + ZOOM_STEP)}
        >
          +
        </button>
        <button
          type="button"
          className="image-lightbox-control"
          aria-label={t('imageLightbox.save')}
          title={t('imageLightbox.save')}
          onClick={save}
        >
          <Icon name="arrow-down" size="sm" />
        </button>
        {hasGallery && (
          <span
            className="image-lightbox-position"
            data-openbitfun-component="image-lightbox"
            data-openbitfun-part="position"
          >
            {t('imageLightbox.position', { index: index + 1, total: items.length })}
          </span>
        )}
      </div>
    </Dialog>
  );
}

/**
 * Full-size preview for an image rendered by any product surface.
 *
 * The caller owns the state: an inline image, a tool-result image and a
 * composer attachment all resolve their own bytes, so the surface that
 * resolved them owns the overlay as well. The stage, navigation, toolbar and
 * position badge are declared as Appearance parts; the scrim and the close
 * control are design-system `dialog` chrome that this component restyles.
 */
export function ImageLightbox({ image, onClose }: {
  image: ImageLightboxState | null;
  onClose: () => void;
}) {
  if (!image) return null;
  return <ImageLightboxDialog image={image} onClose={onClose} />;
}
