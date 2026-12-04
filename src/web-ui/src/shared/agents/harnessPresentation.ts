import type { IconName } from '@openbitfun/ui';
import type { HarnessId } from './identity';

export const HARNESS_PRESENTATION: Record<HarnessId, { icon: IconName; gear: 1 | 2 | 3 | 'creative' }> = {
  Standard: { icon: 'standard', gear: 2 },
};
