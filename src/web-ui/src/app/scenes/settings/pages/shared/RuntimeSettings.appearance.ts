import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const runtimeSettingsAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'runtime-settings',
  parts: [
    { id: 'root' },

    { id: 'control' },
    { id: 'platformNote' },
    { id: 'modalFooter' },
    { id: 'restartModal' },
  ],
  facets: [
    {
      id: 'view',
      attribute: 'data-openbitfun-view',
      values: [
        'permissions',
        'execution',
        'browser-desktop-control',
      ],
    },
  ],
  states: [
    // M7B: the companion chooser was removed; no runtime-settings page renders
    // selected/expanded state anymore.
  ],
};
