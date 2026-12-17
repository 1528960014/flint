import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const voiceInputSettingsAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'voice-input-settings',
  parts: [
    { id: 'root' },
    { id: 'models' },
    { id: 'modelCard' },
    { id: 'cloud' },
  ],
};
