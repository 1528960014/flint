import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const collabRoomSceneAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'collab-room',
  parts: [
    { id: 'root' },
    { id: 'topbar' },
    { id: 'sidebar' },
    { id: 'timeline' },
    { id: 'inspector' },
  ],
};
