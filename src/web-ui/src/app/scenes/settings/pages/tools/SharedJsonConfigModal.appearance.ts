import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const sharedJsonConfigModalAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'shared-json-config-modal',
  parts: [
    { id: 'root' },
    { id: 'hint' },
    { id: 'editor' },
    { id: 'state' },
  ],
};
