import { describe, expect, it } from 'vitest';
import type { FlintItem } from './types';
import {
  FLINT_ITEM_GROUP_ORDER,
  FLINT_ITEM_STALE_DAYS,
  buildFlintItemGroups,
  flintItemGroupOf,
  matchesInboxFilter,
  matchesItemSearch,
  selectItemsNeedingOwner,
} from './itemGroups';

const NOW = Date.parse('2026-06-10T12:00:00.000Z');

function item(overrides: Partial<FlintItem> = {}): FlintItem {
  return {
    id: 'item-1',
    number: 1,
    version: 1,
    title: 'Fix the flaky test',
    description: '',
    doneMeans: '',
    status: 'in_progress',
    waitingNote: null,
    sessionId: null,
    questions: [],
    links: [],
    createdAt: '2026-06-10T10:00:00.000Z',
    updatedAt: '2026-06-10T10:00:00.000Z',
    ...overrides,
  };
}

describe('flintItemGroupOf', () => {
  it('maps open statuses and keeps snoozing above the status bucket', () => {
    expect(flintItemGroupOf(item({ status: 'needs_you' }), NOW)).toBe('needs_you');
    expect(flintItemGroupOf(item({ status: 'in_progress' }), NOW)).toBe('working');
    expect(flintItemGroupOf(item({ status: 'waiting' }), NOW)).toBe('waiting');
    expect(flintItemGroupOf(item({ status: 'planned' }), NOW)).toBe('planned');
    expect(flintItemGroupOf(item({
      status: 'needs_you',
      snoozedUntil: '2026-06-11T12:00:00.000Z',
    }), NOW)).toBe('snoozed');
  });

  it('falls back from an expired snooze and ages planned items into stale', () => {
    expect(flintItemGroupOf(item({
      status: 'planned',
      snoozedUntil: '2026-06-10T11:00:00.000Z',
    }), NOW)).toBe('planned');
    const staleAfter = FLINT_ITEM_STALE_DAYS * 86_400_000 + 1;
    expect(flintItemGroupOf(item({
      status: 'planned',
      createdAt: new Date(NOW - staleAfter).toISOString(),
    }), NOW)).toBe('stale');
    expect(flintItemGroupOf(item({ status: 'done' }), NOW)).toBe('closed');
    expect(flintItemGroupOf(item({ status: 'cancelled' }), NOW)).toBe('closed');
  });
});

describe('buildFlintItemGroups', () => {
  it('emits the fixed order, drops empty groups, and folds closed by default', () => {
    const groups = buildFlintItemGroups([
      item({ id: 'w', number: 2, status: 'in_progress' }),
      item({ id: 'n', number: 3, status: 'needs_you' }),
      item({ id: 'd', number: 4, status: 'done' }),
    ], { now: NOW });

    expect(groups.map(group => group.id)).toEqual(['needs_you', 'working']);
    expect(FLINT_ITEM_GROUP_ORDER.slice(0, 2)).toEqual(['needs_you', 'working']);

    const withClosed = buildFlintItemGroups([
      item({ id: 'd', number: 4, status: 'done' }),
    ], { now: NOW, includeClosed: true });
    expect(withClosed.map(group => group.id)).toEqual(['closed']);
  });

  it('orders unseen first, then newest activity, then number', () => {
    const groups = buildFlintItemGroups([
      item({ id: 'old', number: 1, updatedAt: '2026-06-10T09:00:00.000Z', lastEventId: 'e-1' }),
      item({ id: 'new', number: 2, updatedAt: '2026-06-10T11:00:00.000Z', lastEventId: 'e-2' }),
      item({ id: 'unseen', number: 3, updatedAt: '2026-06-10T08:00:00.000Z', othersLastEventId: 'e-3' }),
    ], { now: NOW, seenEventIds: { new: 'e-2', old: 'e-1' } });

    expect(groups[0].items.map(entry => entry.id)).toEqual(['unseen', 'new', 'old']);
  });

  it('orders snoozed by wake time and stale oldest first', () => {
    const groups = buildFlintItemGroups([
      item({ id: 's2', number: 1, status: 'planned', snoozedUntil: '2026-06-12T10:00:00.000Z' }),
      item({ id: 's1', number: 2, status: 'planned', snoozedUntil: '2026-06-11T10:00:00.000Z' }),
      item({
        id: 'stale-new', number: 3, status: 'planned',
        createdAt: '2026-05-20T10:00:00.000Z', updatedAt: '2026-06-01T10:00:00.000Z',
      }),
      item({
        id: 'stale-old', number: 4, status: 'planned',
        createdAt: '2026-05-01T10:00:00.000Z', updatedAt: '2026-05-02T10:00:00.000Z',
      }),
    ], { now: NOW });

    expect(groups.map(group => group.id)).toEqual(['snoozed', 'stale']);
    expect(groups[0].items.map(entry => entry.id)).toEqual(['s1', 's2']);
    expect(groups[1].items.map(entry => entry.id)).toEqual(['stale-old', 'stale-new']);
  });
});

describe('inbox filters and owner-blocking count', () => {
  it('filters by the four inbox tabs', () => {
    expect(matchesInboxFilter(item({ status: 'needs_you' }), 'needs_you')).toBe(true);
    expect(matchesInboxFilter(item({ status: 'in_progress' }), 'in_progress')).toBe(true);
    expect(matchesInboxFilter(item({ status: 'waiting' }), 'waiting')).toBe(true);
    expect(matchesInboxFilter(item({ status: 'done' }), 'all')).toBe(true);
    expect(matchesInboxFilter(item({ status: 'done' }), 'needs_you')).toBe(false);
  });

  it('excludes snoozed needs-you items from the blocking count', () => {
    const items = [
      item({ id: 'a', status: 'needs_you' }),
      item({ id: 'b', status: 'needs_you', snoozedUntil: '2026-06-11T10:00:00.000Z' }),
      item({ id: 'c', status: 'in_progress' }),
    ];
    expect(selectItemsNeedingOwner(items, NOW).map(entry => entry.id)).toEqual(['a']);
  });

  it('searches title, owner name, and item number', () => {
    const target = item({ title: 'Flaky suite', description: 'needs retries' });
    expect(matchesItemSearch(target, 'flaky', null)).toBe(true);
    expect(matchesItemSearch(target, 'retries', null)).toBe(true);
    expect(matchesItemSearch(target, '#1', null)).toBe(true);
    expect(matchesItemSearch(target, 'zhang', 'Zhang Wei')).toBe(true);
    expect(matchesItemSearch(target, 'missing', 'Zhang Wei')).toBe(false);
  });
});
