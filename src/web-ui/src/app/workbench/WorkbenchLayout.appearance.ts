import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const workbenchLayoutAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'workbench-layout',
  parts: [
    { id: 'layoutToggle' },
  ],
  states: [
    { id: 'focused', selector: { kind: 'self', suffix: '[data-openbitfun-state~="focused"]' } },
    { id: 'dualPane', selector: { kind: 'self', suffix: '[data-openbitfun-state~="dualPane"]' } },
  ],
};
