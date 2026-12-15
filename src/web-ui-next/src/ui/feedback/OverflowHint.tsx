import { Tooltip as Base } from '@base-ui/react/tooltip';
import { createContext, useContext, useId, useLayoutEffect, useState, type ReactElement, type ReactNode } from 'react';
import { MotionProvider } from '../motion/MotionProvider';

type Handle = ReturnType<typeof Base.createHandle<string | undefined>>;
const Controls = createContext<Handle | null>(null);

function clippedLabel(host: Element) {
  const labels = host.querySelectorAll<HTMLElement>('[data-overflow-label], .truncate');
  for (const label of labels) if (label.scrollWidth > label.clientWidth) return label;
  return host.scrollWidth > host.clientWidth ? host : null;
}

/** One async animation tier and one detached tooltip per workbench region,
 * not a feature-loader + floating popup store on every list button. */
function Boundary({ children }: { children: ReactNode }) {
  const [handle] = useState(() => Base.createHandle<string | undefined>());
  const [anchor, setAnchor] = useState<Element | null>(null);
  const id = useId();
  useLayoutEffect(() => {
    if (!anchor) return;
    const ids = () => anchor.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean) ?? [];
    anchor.setAttribute('aria-describedby', [...new Set([...ids(), id])].join(' '));
    const Resize = anchor.ownerDocument.defaultView?.ResizeObserver;
    const closeIfFits = () => { if (!clippedLabel(anchor)) handle.close(); };
    const observer = Resize && new Resize(closeIfFits);
    const content = new MutationObserver(closeIfFits);
    content.observe(anchor, { subtree: true, characterData: true, childList: true });
    observer?.observe(anchor);
    return () => {
      observer?.disconnect(); content.disconnect();
      const rest = ids().filter(part => part !== id);
      if (rest.length) anchor.setAttribute('aria-describedby', rest.join(' '));
      else anchor.removeAttribute('aria-describedby');
    };
  }, [anchor, handle, id]);

  return <Controls.Provider value={handle}><MotionProvider>{children}</MotionProvider>
    <Base.Root handle={handle} onOpenChange={(open, details) => {
      const host = details.trigger;
      if (open && (!host || !clippedLabel(host))) { details.cancel(); return; }
      setAnchor(open ? host ?? null : null);
    }}>{({ payload }) => <Base.Portal><Base.Positioner sideOffset={6} className="z-50">
      <Base.Popup data-slot="overflow-tooltip" id={id} role="tooltip"
        className="max-w-[min(24rem,var(--available-width))] rounded-md border-[length:var(--flint-hairline)] border-border bg-surface-elevated px-2 py-1 text-xs text-text shadow-popup [overflow-wrap:anywhere]">
        {payload || anchor?.textContent}
      </Base.Popup>
    </Base.Positioner></Base.Portal>}</Base.Root>
  </Controls.Provider>;
}

export function ControlScope({ children }: { children: ReactNode }) {
  return useContext(Controls) ? <>{children}</> : <Boundary>{children}</Boundary>;
}

export interface OverflowHintProps {
  /** Single ref/props-forwarding host; no additional tab stop. */
  children: ReactElement<{ id?: string }>;
  text?: string;
  disabled?: boolean;
}
function Trigger({ children, text, disabled }: OverflowHintProps) {
  const handle = useContext(Controls)!;
  return <Base.Trigger id={children.props.id} handle={handle} disabled={disabled} payload={text} render={children} />;
}

/** Measure on open intent, not on every row mount/resize. */
export function OverflowHint(props: OverflowHintProps) {
  return <ControlScope><Trigger {...props} /></ControlScope>;
}
