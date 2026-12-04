import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const turnChangedFilesBarAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'turn-changed-files',
  parts: [
    { id: 'root' },
    { id: 'chip' },
    { id: 'name' },
    { id: 'stats' },
  ],
};
