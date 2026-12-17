import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const themeQuickSwitcherAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'theme-quick-switcher',
  parts: [
    { id: 'surface' },
    { id: 'header' },
    { id: 'grid' },
    { id: 'optics' },
    { id: 'footer' },
  ],
};
