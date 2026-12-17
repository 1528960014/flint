import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const acpStartupDockAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'acp-startup-dock',
  parts: [
    { id: 'root' },
    { id: 'pill' },
    { id: 'indicator' },
    { id: 'body' },
  ],
  states: [
    { id: 'loading', selector: { kind: 'self', suffix: '[data-openbitfun-state~="loading"]' } },
    { id: 'ready', selector: { kind: 'self', suffix: '[data-openbitfun-state~="ready"]' } },
    { id: 'error', selector: { kind: 'self', suffix: '[data-openbitfun-state~="error"]' } },
  ],
};
