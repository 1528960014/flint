import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const subagentElementDealStripAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'subagent-element-deal-strip',
  parts: [
    { id: 'root' },
    { id: 'group' },
    { id: 'summary' },
    { id: 'status' },
    { id: 'details' },
  ],
  states: [
    { id: 'dealing', selector: { kind: 'self', suffix: '[data-openbitfun-state~="dealing"]' } },
    { id: 'settled', selector: { kind: 'self', suffix: '[data-openbitfun-state~="settled"]' } },
    { id: 'failed', selector: { kind: 'self', suffix: '[data-openbitfun-state~="failed"]' } },
    { id: 'cancelled', selector: { kind: 'self', suffix: '[data-openbitfun-state~="cancelled"]' } },
  ],
};
