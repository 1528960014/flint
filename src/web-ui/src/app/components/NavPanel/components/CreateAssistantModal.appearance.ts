import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const createAssistantModalAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'create-assistant-modal',
  parts: [
    { id: 'root' },
    { id: 'identity' },
    { id: 'persona' },
    { id: 'runtime' },
    { id: 'runtimePanel' },
    { id: 'engineGrid' },
    { id: 'modelList' },
  ],
};
