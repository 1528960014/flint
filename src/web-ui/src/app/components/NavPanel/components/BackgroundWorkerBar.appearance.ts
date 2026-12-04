import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance/types';

/**
 * Bottom-left background worker bar. Parts mirror the exact DOM contracts
 * declared in `BackgroundWorkerBar.tsx`.
 */
export const backgroundWorkerBarAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'background-worker-bar',
  parts: [
    { id: 'root' },
    { id: 'pill' },
    { id: 'popover' },
    { id: 'statusBadge' },
    { id: 'workerRow' },
    { id: 'steerInput' },
  ],
  states: [
    { id: 'working', selector: { kind: 'self', suffix: '[data-openbitfun-state~="working"]' } },
    { id: 'expanded', selector: { kind: 'self', suffix: '[data-openbitfun-state~="expanded"]' } },
    { id: 'error', selector: { kind: 'self', suffix: '[data-openbitfun-state~="error"]' } },
  ],
};
