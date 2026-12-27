import { useLayoutEffect, type RefObject } from 'react';
import type { Route } from '../catalog/pagesComposer';

const FLASH_DURATION_MS = 1000;
const RESOLVE_TIMEOUT_MS = 2000;
const MAX_FLASH_HEIGHT_PX = 260;

const PAGE_CONTAINER_SELECTOR = '.sv-sheet, .sv-sub, .sv-embedded, .sv-embedded-page, [data-settings-v2-page], [data-settings-v2-subpage]';

function canFlashTarget(element: HTMLElement): boolean {
  if (element.matches(PAGE_CONTAINER_SELECTOR)) return false;
  const height = element.getBoundingClientRect().height;
  return height <= MAX_FLASH_HEIGHT_PX;
}

function escapeSelector(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`);
}

function findRowElement(root: HTMLElement, rowId: string, fallbackSelector?: string): HTMLElement | null {
  const escaped = escapeSelector(rowId);
  const direct = root.querySelector<HTMLElement>(
    `[data-setting-row="${escaped}"], [data-drill="${escaped}"], #settings-section-${escaped}`,
  );
  if (direct) return direct;
  if (!fallbackSelector) return null;
  try {
    return root.querySelector<HTMLElement>(fallbackSelector);
  } catch {
    return null;
  }
}

function focusTarget(element: HTMLElement, restore: boolean): void {
  const from = document.activeElement;
  const shouldFocus = restore
    || from === null
    || from === document.body
    || Boolean(from.closest('.openbitfun-settings-nav, .openbitfun-settings-modal__directory, #settings-nav-results, [data-settings-back]'));
  if (!shouldFocus) return;
  if (restore) {
    element.focus({ preventScroll: true });
    return;
  }
  const control = element.matches('button, input, select, textarea, [tabindex]')
    ? element
    : element.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled), [role="switch"], [role="combobox"], [tabindex]:not([tabindex="-1"])');
  const target = control ?? element;
  if (target === element && !target.hasAttribute('tabindex')) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

/**
 * Scroll a navigated row into view, transfer focus cleanly, and briefly flash it
 * only when explicitly requested (`flash: true`) on a single row / compact target.
 */
export function useRowFocus(
  rootRef: RefObject<HTMLElement | null>,
  route: Route,
  navigationRequestId: number,
  enabled: boolean,
  fallbackSelector?: string,
): void {
  const { rowId, restore, flash } = route as Route & { restore?: boolean; flash?: boolean };

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!enabled || !root || !rowId) return;

    let flashTimer: number | undefined;
    let stopTimer: number | undefined;
    let observer: MutationObserver | undefined;
    let settled = false;

    const cleanupObservers = () => {
      observer?.disconnect();
      observer = undefined;
      if (stopTimer !== undefined) {
        window.clearTimeout(stopTimer);
        stopTimer = undefined;
      }
    };

    const apply = (target: HTMLElement) => {
      settled = true;
      cleanupObservers();
      target.scrollIntoView?.({ block: 'center', inline: 'nearest' });
      focusTarget(target, Boolean(restore));
      if (restore || !flash || !canFlashTarget(target)) return;
      target.removeAttribute('data-sv-flash');
      void target.offsetWidth;
      target.setAttribute('data-sv-flash', 'true');
      flashTimer = window.setTimeout(() => {
        target.removeAttribute('data-sv-flash');
      }, FLASH_DURATION_MS);
    };

    const immediate = findRowElement(root, rowId, fallbackSelector);
    if (immediate) {
      apply(immediate);
    } else {
      observer = new MutationObserver(() => {
        if (settled) return;
        const found = findRowElement(root, rowId, fallbackSelector);
        if (found) apply(found);
      });
      observer.observe(root, { childList: true, subtree: true });
      stopTimer = window.setTimeout(cleanupObservers, RESOLVE_TIMEOUT_MS);
    }

    const cancelPending = () => { if (!settled) cleanupObservers(); };
    const events = ['wheel', 'pointerdown', 'touchstart', 'keydown'] as const;
    events.forEach(event => root.addEventListener(event, cancelPending, { passive: true }));

    return () => {
      cleanupObservers();
      if (flashTimer !== undefined) window.clearTimeout(flashTimer);
      events.forEach(event => root.removeEventListener(event, cancelPending));
      root.querySelectorAll('[data-sv-flash]').forEach(el => el.removeAttribute('data-sv-flash'));
    };
  }, [rootRef, rowId, restore, flash, navigationRequestId, enabled, fallbackSelector]);
}
