import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const characterPacksSettingsAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'character-packs-settings',
  parts: [
    { id: 'list' },
    { id: 'card' },
    { id: 'previews' },
    { id: 'meta' },
  ],
};
