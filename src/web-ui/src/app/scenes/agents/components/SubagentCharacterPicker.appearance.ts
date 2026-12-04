import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const subagentCharacterPickerAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'subagent-character-picker',
  componentAttribute: 'data-openbitfun-product-component',
  parts: [
    { id: 'root', visualRole: 'control' },
  ],
};
