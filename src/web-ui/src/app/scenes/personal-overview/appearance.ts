import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance/types';

export const personalOverviewAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'personal-overview',
  parts: [
    { id: 'root' },
    { id: 'metrics' },
    { id: 'activity' },
    { id: 'agents' },
    { id: 'catalog' },
    { id: 'miniAppLogos' },
  ],
};
