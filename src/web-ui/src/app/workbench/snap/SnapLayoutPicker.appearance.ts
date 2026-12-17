import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const snapLayoutPickerAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'snap-layout-picker',
  parts: [
    { id: 'root' },
    { id: 'header' },
    { id: 'grid' },
    { id: 'card' },
  ],
};
