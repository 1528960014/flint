import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance/types';

export const settingsAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'settings',
  parts: [
    { id: 'root', propertyProfile: 'layout', visualRole: 'workspace', continuityGroup: 'settings-workspace' },
    { id: 'content', propertyProfile: 'layout', visualRole: 'continuous-surface', continuityGroup: 'settings-workspace' },
    { id: 'loading', propertyProfile: 'overlay', visualRole: 'content' },
    { id: 'modalOverlay', propertyProfile: 'overlay', visualRole: 'decoration' },
    { id: 'modalSurface', propertyProfile: 'overlay', visualRole: 'workspace', continuityGroup: 'settings-workspace' },
    { id: 'modalSidebar', propertyProfile: 'layout', visualRole: 'panel', continuityGroup: 'settings-workspace' },
    { id: 'modalBody', propertyProfile: 'layout', visualRole: 'continuous-surface', continuityGroup: 'settings-workspace' },
    { id: 'modalClose', propertyProfile: 'control', visualRole: 'control' },
  ],
  facets: [{
    id: 'page',
    attribute: 'data-openbitfun-page',
    values: [
      'application.general',
      'application.appearance',
      'application.input',
      'ai.models',
      'ai.session',
      'ai.memory',
      'ai.execution',
      'development.workspace',
      'tools.mcp',
      'tools.desktop-control',
      'tools.external-agents',
      'data.storage',
      'data.diagnostics',
    ],
  }],
};
