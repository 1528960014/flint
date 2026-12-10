import { LoaderCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useMotionReduced } from '../motion/core-reduced-motion';
import './feedback.css';

/** Keep a readable static mark without paying for a hidden animation. The
 * owning control/region supplies its accessible name and busy state. */
export function BusyMark() {
  const ref = useRef<SVGSVGElement>(null);
  const [visible, setVisible] = useState(false);
  const reduced = useMotionReduced();
  useEffect(() => {
    const node = ref.current, Observer = node?.ownerDocument.defaultView?.IntersectionObserver;
    if (!node || !Observer || reduced) return;
    const observer = new Observer(entries => setVisible(entries.some(entry => entry.isIntersecting)));
    observer.observe(node);
    return () => observer.disconnect();
  }, [reduced]);
  return <LoaderCircle aria-hidden data-slot="busy-mark" data-running={visible && !reduced || undefined}
    ref={ref} className="size-3.5 shrink-0" />;
}
