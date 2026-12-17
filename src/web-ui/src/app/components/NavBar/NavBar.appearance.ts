import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const navBarAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'nav-bar',
  parts: [{ id: 'root' }, { id: 'brand' }, { id: 'panelToggle' }, { id: 'back' }, { id: 'forward' }, { id: 'title', visualRole: 'content' }],
  states: [{ id: 'collapsed', selector: { kind: 'self', suffix: '[data-openbitfun-state~="collapsed"]' } }],
};
