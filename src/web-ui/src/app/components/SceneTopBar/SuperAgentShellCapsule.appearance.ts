import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const superAgentShellCapsuleAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'super-agent-shell-capsule',
  parts: [
    { id: 'root' },
    { id: 'trigger' },
    { id: 'inbox' },
    { id: 'header' },
    { id: 'body' },
  ],
};
