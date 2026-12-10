import { useLayoutEffect, useRef, useState } from 'react';

/** Measure the owning pane, not the window. Resizing on the same side of a
 * breakpoint doesn't change state or the user's persisted layout. */
export function useNarrowPane<T extends HTMLElement>(threshold: number) {
  const ref = useRef<T>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => { if (node.clientWidth > 0) setNarrow(node.clientWidth < threshold); };
    measure();
    const Resize = node.ownerDocument.defaultView?.ResizeObserver;
    if (!Resize) return;
    const observer = new Resize(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [threshold]);
  return [ref, narrow] as const;
}
