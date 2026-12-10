import { createContext, type RefCallback, type RefObject } from 'react';

// The root, not the animated face, owns focus trapping and finalFocus.
export const DialogActions = createContext<RefObject<{ unmount: () => void } | null> | null>(null);

interface Presentation {
  command?: boolean;
  onNode: RefCallback<HTMLDivElement>;
  finalFocus: () => HTMLElement | boolean;
}
// Consumed by the outermost Dialog only; child portals keep their own recipe.
export const OverlayPresentation = createContext<Presentation | null>(null);
export const DialogPresentation = createContext<Presentation | null>(null);
