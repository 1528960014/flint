import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance/types';

export const extensionsAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  // M7B removed the standalone Extensions scene; the workbench panel and the
  // declarative panel host remain the only live DOM contracts.
  id: 'extensions',
  parts: [{ id: 'workbenchPanel' }, { id: 'panel' }],
};
