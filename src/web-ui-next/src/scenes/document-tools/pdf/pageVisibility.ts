/** A single near-page observer per scroll surface; observers and canvas memory
 * don't grow with page count. Far pages keep just a measured-size placeholder. */
export function pageVisibility() {
  const listeners = new Map<Element, (near: boolean) => void>();
  let observer: IntersectionObserver | undefined;
  return (node: Element, notify: (near: boolean) => void) => {
    observer ??= new IntersectionObserver(entries => {
      for (const e of entries) listeners.get(e.target)?.(e.isIntersecting);
    }, {root:node.closest('[data-slot="pdf-scroll"]'),rootMargin:'100% 0px'});
    listeners.set(node,notify);observer.observe(node);
    return () => {
      listeners.delete(node);observer?.unobserve(node);
      if (!listeners.size) { observer?.disconnect(); observer=undefined; }
    };
  };
}
/** All children are ordered page placeholders and share the relative scroll parent. */
export function currentPdfPage(scroll: HTMLElement) {
  let low=0,high=scroll.children.length-1;
  const probe=scroll.scrollTop+Math.min(64,scroll.clientHeight/2);
  while(low<high){
    const mid=(low+high+1)>>1;
    if((scroll.children[mid] as HTMLElement).offsetTop<=probe)low=mid;
    else high=mid-1;
  }
  return low+1;
}
