import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance/types';

/**
 * Card and detail projection embedded in the Spark gallery scene. The scene
 * shell stays `miniapp-gallery`; these parts belong to the reusable views that
 * are also rendered from other hosts.
 */
export const miniAppGalleryViewAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'miniapp-gallery-view',
  parts: [
    { id: 'root' },
    { id: 'detail' },
    { id: 'item' },
    { id: 'summary' },
    { id: 'title' },
    { id: 'content' },
    { id: 'tools' },
    { id: 'categoryFilters' },
    { id: 'actions' },
  ],
  states: [],
};
