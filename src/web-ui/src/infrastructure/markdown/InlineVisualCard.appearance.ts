import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

/**
 * Inline, sandboxed visual previews inside markdown. The card chrome and the
 * fullscreen overlay are product-owned; guest content stays inside an opaque
 * origin iframe and is intentionally not part of the host appearance contract.
 */
export const inlineVisualAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'inline-visual',
  parts: [
    { id: 'root', visualRole: 'content' },
    { id: 'header', visualRole: 'toolbar' },
    { id: 'actions', propertyProfile: 'control', visualRole: 'toolbar' },
    { id: 'body', visualRole: 'content' },
    { id: 'source', propertyProfile: 'paint', visualRole: 'content' },
    { id: 'preview', visualRole: 'content' },
    { id: 'toggle', propertyProfile: 'control', visualRole: 'control' },
    { id: 'overlay', visualRole: 'dialog' },
    { id: 'overlayPanel', visualRole: 'dialog' },
    { id: 'overlayHeader', visualRole: 'toolbar' },
    { id: 'overlayBody', visualRole: 'content' },
  ],
};
