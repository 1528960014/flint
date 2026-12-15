import { createContext, useContext } from 'react';
import type { EffortPaint } from '@/domains/appearance/effortVisuals';

export interface ComposerEffortFeedback {
  select: (owner: symbol, paint: EffortPaint | null) => void;
  preview: (owner: symbol, paint: EffortPaint | null, dragging?: boolean) => void;
  settle: () => void;
}

export const ComposerEffortContext = createContext<ComposerEffortFeedback | null>(null);

export const useComposerEffort = () => useContext(ComposerEffortContext);
