import { readFlowChatScrollTop } from './flowChatScrollCoordinates';
import { readFlowChatViewportGeometry, type FlowChatViewportGeometry } from './flowChatViewportGeometry';

export interface FlowChatTurnViewportEntry {
  turnId: string | null;
  top: number;
  bottom: number;
}

/**
 * Resolve visible Turns from physical item geometry, not the virtualizer's
 * rendered range. The rendered range includes overscan and a Turn can remain
 * visible after its user-message header has been virtualized away.
 */
export function resolveVisibleFlowChatTurnIds(
  entries: readonly FlowChatTurnViewportEntry[],
  viewportTop: number,
  viewportBottom: number,
): string[] {
  const visibleTurnIds: string[] = [];
  const seenTurnIds = new Set<string>();

  for (const entry of entries) {
    const { turnId } = entry;
    if (
      !turnId
      || seenTurnIds.has(turnId)
      || entry.bottom <= viewportTop
      || entry.top >= viewportBottom
    ) {
      continue;
    }
    seenTurnIds.add(turnId);
    visibleTurnIds.push(turnId);
  }

  return visibleTurnIds;
}

/** Publish once per frame. Consume scroll-event geometry in its read phase:
 * keep only the visible ids, never row bounds for a later anchor.
 * A layout/resize request supersedes this answer even at the same offset. */
export function createVisibleTurnFrame(
  getScroller: () => HTMLElement | null,
  publish: (turnIds: string[]) => void,
) {
  let frame: number | null = null;
  let pending: { scroller: HTMLElement; offset: number; turnIds: string[] } | undefined;

  function flush() {
    frame = null;
    const sample = pending;
    pending = undefined;
    const scroller = getScroller();
    if (!scroller) return;
    if (sample?.scroller === scroller && sample.offset === readFlowChatScrollTop(scroller)) {
      publish(sample.turnIds);
    } else {
      const { rows, top, bottom } = readFlowChatViewportGeometry(scroller);
      publish(resolveVisibleFlowChatTurnIds(rows, top, bottom));
    }
  }

  return {
    schedule(sample?: FlowChatViewportGeometry) {
      pending = sample && {
        scroller: sample.scroller,
        offset: sample.scrollTop,
        turnIds: resolveVisibleFlowChatTurnIds(sample.rows, sample.top, sample.bottom),
      };
      if (frame === null) frame = requestAnimationFrame(flush);
    },
    cancel() {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      pending = undefined;
    },
  };
}
