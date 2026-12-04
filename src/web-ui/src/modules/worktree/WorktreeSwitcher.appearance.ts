import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const worktreeSwitcherAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'worktree-switcher',
  parts: [
    { id: 'root' },
    { id: 'trigger' },
    { id: 'menu' },
    { id: 'form' },
  ],
};
