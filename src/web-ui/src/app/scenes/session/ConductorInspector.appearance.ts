import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const conductorInspectorAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'conductor-inspector',
  parts: [
    { id: 'root' },
    { id: 'header' },
    { id: 'tabs' },
    { id: 'body' },
    { id: 'dock' },
  ],
};
