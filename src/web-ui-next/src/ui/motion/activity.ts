/** These leases exist only for the lifetime of a finite effect. All live
 * effects in a document share the observers; mounting a card costs no RAF. */
type Cleanup = () => void;
type Win = Window & typeof globalThis;
const guards = new WeakMap<Document, ReturnType<typeof createGuard>>();

function reduced(doc: Document, media?: MediaQueryList) {
  return doc.hidden || media?.matches || doc.documentElement.dataset.flintReducedMotion === 'reduce';
}
function createGuard(doc: Document, win: Win, media?: MediaQueryList) {
  const effects = new Map<Element, Cleanup>();
  const stopAll = () => { if (reduced(doc, media)) for (const stop of [...effects.values()]) stop(); };
  const attr = new win.MutationObserver(stopAll);
  attr.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-flint-reduced-motion'] });
  const visibility = win.IntersectionObserver && new win.IntersectionObserver(entries => {
    for (const entry of entries) if (!entry.isIntersecting) effects.get(entry.target)?.();
  });
  media?.addEventListener('change', stopAll);
  doc.addEventListener('visibilitychange', stopAll);
  return {
    watch(node: Element, stop: Cleanup) {
      effects.set(node, stop);
      visibility?.observe(node);
      return () => {
        if (effects.get(node) !== stop) return;
        effects.delete(node);
        visibility?.unobserve(node);
        if (effects.size) return;
        attr.disconnect();
        visibility?.disconnect();
        media?.removeEventListener('change', stopAll);
        doc.removeEventListener('visibilitychange', stopAll);
        guards.delete(doc);
      };
    },
  };
}

export function whileVisible(node: HTMLElement, stop: Cleanup): Cleanup | null {
  const doc = node.ownerDocument;
  const win = doc.defaultView;
  if (!win || !node.isConnected) return null;
  const media = win.matchMedia?.('(prefers-reduced-motion: reduce)');
  if (reduced(doc, media)) return null;
  if (node.checkVisibility && !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return null;
  const rect = node.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.bottom <= 0 ||
      rect.left >= win.innerWidth || rect.top >= win.innerHeight) return null;
  let guard = guards.get(doc);
  if (!guard) { guard = createGuard(doc, win, media); guards.set(doc, guard); }
  return guard.watch(node, stop);
}

type Tick = (now: number) => void;
const queues = new WeakMap<Window, { ticks: Set<Tick>; frame: number | null }>();

/** A single frame services simultaneous KPI changes, without a React root
 * update or a sleeping frame loop between changes. */
export function tween(node: HTMLElement, paint: (progress: number) => void, duration: number): Cleanup {
  const win = node.ownerDocument.defaultView;
  if (!win?.requestAnimationFrame) { paint(1); return () => {}; }
  const queue = queues.get(win) ?? { ticks: new Set<Tick>(), frame: null };
  const unwatch = whileVisible(node, finish);
  if (!unwatch) { paint(1); return () => {}; }
  queues.set(win, queue);
  function finish() { cancel(); paint(1); }
  const start = win.performance.now();
  const tick: Tick = now => {
    const t = Math.max(0, (now - start) / duration);
    if (t >= 1 || !node.isConnected) finish();
    else paint(1 - (1 - t) ** 3);
  };
  function frame(now: number) {
    queue.frame = null;
    for (const run of queue.ticks) run(now);
    if (queue.ticks.size && queue.frame === null) queue.frame = win!.requestAnimationFrame(frame);
  }
  function cancel() {
    unwatch?.();
    if (!queue.ticks.delete(tick) || queue.ticks.size) return;
    if (queue.frame !== null) win!.cancelAnimationFrame(queue.frame);
    queue.frame = null;
    queues.delete(win!);
  }
  paint(0);
  queue.ticks.add(tick);
  if (queue.frame === null) queue.frame = win.requestAnimationFrame(frame);
  return cancel;
}
