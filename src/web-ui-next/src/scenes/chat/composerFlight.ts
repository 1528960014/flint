import { createContext, type RefObject } from 'react';

/** Geometry only; never duplicate the editor, its text, tab stops or files. */
export interface ComposerFlight {
  sessionId: string;
  doc: Document;
  rect: DOMRect;
  previousTurn?: string;
}
export const ComposerOrigin = createContext<RefObject<ComposerFlight | null> | null>(null);
