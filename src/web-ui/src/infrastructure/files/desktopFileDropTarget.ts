type Point = { x: number; y: number };
type ReadTarget = () => HTMLElement | null;

// Read current refs when deciding ownership; a window-wide event reaches many listeners.
const targets = new Map<ReadTarget, { acceptsBrowserFiles: boolean }>();

export function physicalDropClientPoint(position: Point, scale: number): Point | null {
  if (!Number.isFinite(scale) || scale <= 0) return null;
  return { x: position.x / scale, y: position.y / scale };
}

function foregroundHit(target: HTMLElement | null, point: Point | null) {
  if (!target?.isConnected || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  const hit = target.ownerDocument.elementFromPoint(point.x, point.y);
  return hit && !hit.closest('[inert], [data-openbitfun-overlay-host], [data-openbitfun-overlay-layer]') ? hit : null;
}

function nearestOwner(hit: Element) {
  for (let node: Element | null = hit; node; node = node.parentElement) {
    for (const [read, policy] of targets) {
      if (read() === node) return { read, node, ...policy };
    }
  }
  return null;
}

export function registerDesktopFileDropTarget(readTarget: ReadTarget, { acceptsBrowserFiles = false } = {}) {
  targets.set(readTarget, { acceptsBrowserFiles });
  return {
    hitAt(target: HTMLElement, point: Point | null): Element | null {
      if (readTarget() !== target) return null;
      const hit = foregroundHit(target, point);
      return hit && target.contains(hit) && nearestOwner(hit)?.read === readTarget ? hit : null;
    },
    unregister() { targets.delete(readTarget); },
  };
}

/** A DOM File fallback may supplement its own native composer, never the file tree or a covered pane. */
export function acceptsBrowserFileDrop(zone: HTMLElement | null, extended: HTMLElement | null, point: Point): boolean {
  const hit = foregroundHit(zone, point);
  if (!zone || !hit || !(zone.contains(hit) || extended?.contains(hit))) return false;
  const owner = nearestOwner(hit);
  // DOM-only zones (including the WebView2 fallback) have no native owner.
  return !owner || (owner.acceptsBrowserFiles && (extended ? owner.node === extended : zone.contains(owner.node)));
}
