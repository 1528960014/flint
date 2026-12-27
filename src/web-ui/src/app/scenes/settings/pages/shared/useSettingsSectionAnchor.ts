import { useLayoutEffect } from 'react';
import { useSettingsStore } from '../../settingsStore';
import type { SettingsSectionId } from '../../settingsTypes';

const SECTION_FLASH_DURATION_MS = 1000;
const MAX_SECTION_FLASH_HEIGHT_PX = 260;

/** Search and legacy links point into the existing page, without opening another view. */
export function useSettingsSectionAnchor(sectionId: SettingsSectionId, ready = true): string {
  const target = useSettingsStore(state => state.activeSectionId);
  const requestId = useSettingsStore(state => state.navigationRequestId);
  const id = `settings-section-${sectionId}`;

  useLayoutEffect(() => {
    if (!ready || target !== sectionId) return;
    const anchor = document.getElementById(id);
    if (!anchor) return;
    const content = anchor.closest('.openbitfun-config-page-content__inner');
    let following = true;
    const align = () => {
      if (following) anchor.scrollIntoView?.({ block: 'start', inline: 'nearest' });
    };
    // Preceding sections can finish loading later. Keep the requested section
    // aligned until the user starts interacting with the page.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(align);
    const stop = () => { following = false; observer?.disconnect(); };
    if (content) observer?.observe(content);
    align();
    // Transfer keyboard focus only on a deliberate navigation, never on a background refresh.
    const from = document.activeElement;
    if (from === document.body || from?.closest('.openbitfun-settings-nav, .openbitfun-settings-modal__directory')) {
      if (!anchor.hasAttribute('tabindex')) anchor.tabIndex = -1;
      anchor.focus({ preventScroll: true });
    }

    // Guard section flash to compact targets so large panels are never painted full-height.
    const canFlash = !anchor.matches('.sv-sheet, .sv-sub, .sv-embedded, [data-settings-v2-subpage]')
      && anchor.getBoundingClientRect().height <= MAX_SECTION_FLASH_HEIGHT_PX;
    let flashTimer: number | undefined;
    if (canFlash) {
      anchor.removeAttribute('data-settings-flash');
      void anchor.offsetWidth;
      anchor.setAttribute('data-settings-flash', 'true');
      flashTimer = window.setTimeout(() => {
        anchor.removeAttribute('data-settings-flash');
      }, SECTION_FLASH_DURATION_MS);
    }

    const page = anchor.closest('.openbitfun-config-page-layout');
    const events = ['wheel', 'pointerdown', 'touchstart', 'keydown'] as const;
    events.forEach(event => page?.addEventListener(event, stop, { passive: true }));
    return () => {
      if (flashTimer !== undefined) window.clearTimeout(flashTimer);
      anchor.removeAttribute('data-settings-flash');
      observer?.disconnect();
      events.forEach(event => page?.removeEventListener(event, stop));
    };
  }, [id, ready, requestId, sectionId, target]);

  return id;
}
