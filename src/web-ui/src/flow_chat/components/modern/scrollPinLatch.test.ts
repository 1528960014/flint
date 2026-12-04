import { describe, expect, it } from 'vitest';
import { resolveScrollPinLatch, SCROLL_PIN_RELEASE_PX } from './scrollPinLatch';

describe('scroll pin latch', () => {
  it('holds follow for upward travel that stays inside the pin band', () => {
    expect(resolveScrollPinLatch({
      direction: 'before',
      travelPx: 8,
      distanceFromTailPx: 0,
      following: true,
    })).toBe('hold');
    expect(resolveScrollPinLatch({
      direction: 'before',
      travelPx: 4,
      distanceFromTailPx: SCROLL_PIN_RELEASE_PX - 4,
      following: true,
    })).toBe('hold');
  });

  it('releases once projected travel passes the threshold', () => {
    expect(resolveScrollPinLatch({
      direction: 'before',
      travelPx: 1,
      distanceFromTailPx: SCROLL_PIN_RELEASE_PX,
      following: true,
    })).toBe('release');
  });

  it('re-attaches on a downward move inside the pin band', () => {
    expect(resolveScrollPinLatch({
      direction: 'after',
      distanceFromTailPx: SCROLL_PIN_RELEASE_PX,
      following: true,
    })).toBe('repin');
    expect(resolveScrollPinLatch({
      direction: 'after',
      distanceFromTailPx: SCROLL_PIN_RELEASE_PX + 1,
      following: true,
    })).toBe('release');
  });

  it('never holds when follow is already disengaged', () => {
    expect(resolveScrollPinLatch({
      direction: 'before',
      travelPx: 0,
      distanceFromTailPx: 0,
      following: false,
    })).toBe('release');
  });
});
