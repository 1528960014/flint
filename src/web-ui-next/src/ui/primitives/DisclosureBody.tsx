import './DisclosureBody.css';
import { useLayoutEffect, useRef, type ComponentPropsWithRef } from 'react';

/** Base owns measurement and mount timing. During the short exit transition
 * the subtree may still exist, but must already be outside the tab order. */
export function DisclosureBody({ open, onFocusCapture, inert, ...props }:
  ComponentPropsWithRef<'div'> & { open: boolean }) {
  const returnTo = useRef<{ trigger: HTMLElement; panel: HTMLElement } | null>(null);
  useLayoutEffect(() => {
    const last = returnTo.current;
    if (open || !last) return;
    returnTo.current = null;
    const { activeElement, body } = last.panel.ownerDocument;
    if (activeElement === body || last.panel.contains(activeElement)) last.trigger.focus();
  }, [open]);

  return <div {...props} inert={!open || inert} onFocusCapture={event => {
    onFocusCapture?.(event);
    const panel = event.currentTarget;
    const owner = panel.closest('[data-slot="collapsible"], [data-slot="accordion-item"]');
    const trigger = Array.from(owner?.querySelectorAll<HTMLElement>('[aria-controls]') ?? [])
      .find(el => el.getAttribute('aria-controls') === panel.id);
    if (trigger) returnTo.current = { trigger, panel };
  }} />;
}

export const disclosureButton = 'flint-focus group/disclosure inline-flex min-h-7 items-center gap-1.5 rounded-md text-sm font-medium text-text data-[disabled]:text-text-muted data-[disabled]:cursor-not-allowed';
export const disclosureIcon = 'size-3.5 shrink-0 text-text-muted transition-transform duration-[var(--flint-spring-snappy-duration)] ease-[var(--flint-spring-snappy)] group-aria-expanded/disclosure:rotate-90 rtl:rotate-180 rtl:group-aria-expanded/disclosure:rotate-90';
