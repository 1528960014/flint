import { useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { useIsPresent } from 'motion/react';
import { Menu } from '@/ui';
import { RailInteractive } from './sidebarUtils';

// A portal is not made inert by an inert ancestor in the shell DOM.
export function RailMenu({ children, onOpening }: { children: ReactNode; onOpening?: () => void }) {
  const rail = useContext(RailInteractive);
  const present = useIsPresent();
  const live = rail && present;
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (!live) setOpen(false);
  }, [live]);
  return (
    <Menu
      open={live && open}
      onOpenChange={next => {
        if (next) onOpening?.();
        setOpen(next);
      }}
    >
      {children}
    </Menu>
  );
}
