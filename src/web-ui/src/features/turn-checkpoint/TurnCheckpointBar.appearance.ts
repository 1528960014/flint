import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const turnCheckpointBarAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'turn-checkpoint-bar',
  parts: [
    { id: 'root' },
    { id: 'badge' },
    { id: 'rewind' },
  ],
  states: [
    { id: 'checkpointed', selector: { kind: 'self', suffix: '[data-openbitfun-state~="checkpointed"]' } },
    { id: 'partial', selector: { kind: 'self', suffix: '[data-openbitfun-state~="partial"]' } },
    { id: 'unavailable', selector: { kind: 'self', suffix: '[data-openbitfun-state~="unavailable"]' } },
  ],
};

export const turnRewindDialogAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'turn-rewind-dialog',
  parts: [
    { id: 'root' },
    { id: 'boundary' },
    { id: 'scope' },
    { id: 'checkpoint' },
  ],
  states: [],
};
