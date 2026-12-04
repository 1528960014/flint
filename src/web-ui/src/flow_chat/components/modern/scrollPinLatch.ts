/** Distance from the tail that still counts as pinned. */
export const SCROLL_PIN_RELEASE_PX = 24;

export type ScrollPinAction = 'hold' | 'release' | 'repin';

export interface ScrollPinLatchInput {
  direction: 'before' | 'after';
  /** Travel already requested by this gesture event, in CSS pixels. */
  travelPx?: number;
  /** Current distance between the reader position and the follow target. */
  distanceFromTailPx: number;
  following: boolean;
}

/**
 * Keeps follow pinned through short upward nudges. The latch releases once the
 * projected tail distance passes the threshold; a downward move inside the same
 * band re-attaches instead of requiring an exact landing on the bottom.
 */
export function resolveScrollPinLatch({
  direction,
  travelPx,
  distanceFromTailPx,
  following,
}: ScrollPinLatchInput): ScrollPinAction {
  if (!following) return 'release';
  const distance = Number.isFinite(distanceFromTailPx) ? Math.max(0, distanceFromTailPx) : 0;
  if (direction === 'after') {
    return distance <= SCROLL_PIN_RELEASE_PX ? 'repin' : 'release';
  }
  const travel = Number.isFinite(travelPx) ? Math.max(0, travelPx ?? 0) : 0;
  return distance + travel <= SCROLL_PIN_RELEASE_PX ? 'hold' : 'release';
}
