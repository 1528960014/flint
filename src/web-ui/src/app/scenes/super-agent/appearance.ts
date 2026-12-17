import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const superAgentSceneAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'super-agent',
  parts: [
    { id: 'root' },
    { id: 'topbar' },
    { id: 'workspace' },
    { id: 'leftPane' },
    { id: 'rightPane' },
  ],
};
