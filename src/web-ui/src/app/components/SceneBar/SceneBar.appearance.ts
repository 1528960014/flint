import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';
export const sceneBarAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'scene-bar',
  parts: [
    { id: 'root' },
    { id: 'tabs' },
    { id: 'archiveButton' },
    { id: 'controls' },
    { id: 'dropHint' },
    { id: 'tabDevice' },
  ],
};
