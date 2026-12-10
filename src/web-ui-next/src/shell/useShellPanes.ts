import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import type { PaneSlot } from '@/domains/contracts/layout';
import { useNarrowPane } from '@/ui';

const readingWidth = 480;
export function useShellPanes(sidebarWidth: number, secondaryWidth: number, secondaryVisible: boolean,
  slot: PaneSlot | undefined, overlay: boolean) {
  const [row, compactRail] = useNarrowPane<HTMLDivElement>(readingWidth + sidebarWidth);
  const [workArea, compactPreview] = useNarrowPane<HTMLDivElement>(readingWidth + secondaryWidth);
  const [railSheet, setRailSheet] = useState(false);
  const [previewSheet, setPreviewSheet] = useState(false);
  const railToggle = useRef<HTMLButtonElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  const previous = useRef({ slot, secondaryVisible });
  const toggleRail = useCallback(() => {
    if (compactRail) setRailSheet(open => !open);
    else {
      const rail = document.getElementById('flint-sidebar'), focus = document.activeElement;
      const menuId = focus?.closest('[role="menu"]')?.id;
      const railMenu = menuId && Array.from(rail?.querySelectorAll('[aria-controls]') ?? [])
        .some(trigger => trigger.getAttribute('aria-controls') === menuId);
      if (useAppShellStore.getState().sidebarOpen && (rail?.contains(focus) || railMenu)) {
        railToggle.current?.focus({ preventScroll: true });
      }
      useAppShellStore.getState().toggleSidebar();
    }
  }, [compactRail]);
  useLayoutEffect(() => {
    if (!compactRail || overlay) setRailSheet(false);
  }, [compactRail, overlay]);
  useLayoutEffect(() => {
    // A resize must neither open a modal nor discard the retained preview.
    // A user opening/rebinding the slot in a narrow pane can see it immediately.
    if (!compactPreview || !secondaryVisible || overlay) setPreviewSheet(false);
    else if (previous.current.slot !== slot || !previous.current.secondaryVisible) setPreviewSheet(true);
    previous.current = { slot, secondaryVisible };
  }, [compactPreview, secondaryVisible, slot, overlay]);
  useEffect(() => useWorkbenchLayoutStore.subscribe(s => s.secondaryVisible, open => {
    const focused = document.activeElement;
    if (open) origin.current = focused instanceof HTMLElement ? focused : null;
    else if (focused?.closest('[data-pane-id="secondary"], [data-preview-toggle]')) origin.current?.focus();
  }), []);
  return { row, railToggle, workArea, compactRail, compactPreview, railSheet, setRailSheet, previewSheet, setPreviewSheet, toggleRail, origin };
}
