import { useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import { PrepareDisclosure } from './transcriptProjection';

/** Only a running → settled edge tucks the panel away. The user can then
 * reopen the receipt normally; unrelated chunks must never close it again. */
export function useFinishDisclosure(running: boolean) {
  const [open, setOpen] = useState(false);
  const prepare = useContext(PrepareDisclosure);
  const change = useCallback((next: boolean) => {
    if (next !== open) { prepare(); setOpen(next); }
  }, [open, prepare]);
  const wasRunning = useRef(running);
  useLayoutEffect(() => {
    if (wasRunning.current && !running && open) change(false);
    wasRunning.current = running;
  }, [running, open, change]);
  return [open, change] as const;
}
