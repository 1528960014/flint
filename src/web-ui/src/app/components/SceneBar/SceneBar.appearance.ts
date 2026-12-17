import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';
export const sceneBarAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'scene-bar',
  parts: [
    { id: 'root' },
    { id: 'tabs' },
    { id: 'archiveButton' },
    { id: 'archiveDrawer' },
    { id: 'archiveHead' },
    { id: 'archiveBody' },
    { id: 'archiveUndo' },
    { id: 'controls' },
    { id: 'dropHint' },
    { id: 'tabDevice' },
  ],
};
