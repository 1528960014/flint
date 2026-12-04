/**
 * Item grouping and ordering shared by the inspector list and the cross-project
 * inbox. Pure functions only: both surfaces must derive identical groups from
 * the same item array and clock, and tests pin the ordering contract.
 */

import type { FlintItem } from './types';
import { flintItemHasUnseen, isFlintItemOpen } from './types';

export type FlintItemGroupId =
  | 'needs_you'
  | 'working'
  | 'waiting'
  | 'planned'
  | 'snoozed'
  | 'stale'
  | 'closed';

export interface FlintItemGroup {
  id: FlintItemGroupId;
  items: FlintItem[];
}

/** Visible group order. Snoozed/stale only render when they hold items. */
export const FLINT_ITEM_GROUP_ORDER: readonly FlintItemGroupId[] = [
  'needs_you',
  'working',
  'waiting',
  'planned',
  'snoozed',
  'stale',
  'closed',
];

/** Groups that start folded; the human opens them deliberately. */
export const FLINT_ITEM_FOLDED_GROUPS: readonly FlintItemGroupId[] = [
  'planned',
  'snoozed',
  'stale',
  'closed',
];

export const FLINT_ITEM_GROUP_WINDOW = 5;

/** A planned item untouched for this long is stale, not merely planned. */
export const FLINT_ITEM_STALE_DAYS = 5;

const DAY_MS = 86_400_000;

function timeOf(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
}

function isFuture(iso: string | null | undefined, now: number): boolean {
  const time = timeOf(iso);
  return time !== null && time > now;
}

export function flintItemGroupOf(item: FlintItem, now: number = Date.now()): FlintItemGroupId {
  if (!isFlintItemOpen(item.status)) return 'closed';
  if (isFuture(item.snoozedUntil, now)) return 'snoozed';
  if (item.status === 'needs_you') return 'needs_you';
  if (item.status === 'in_progress') return 'working';
  if (item.status === 'waiting') return 'waiting';
  const created = timeOf(item.createdAt);
  if (created !== null && now - created > FLINT_ITEM_STALE_DAYS * DAY_MS) return 'stale';
  return 'planned';
}

function activityOf(item: FlintItem): number {
  return timeOf(item.updatedAt) ?? timeOf(item.createdAt) ?? 0;
}

function compareActivityDesc(left: FlintItem, right: FlintItem): number {
  return activityOf(right) - activityOf(left) || right.number - left.number;
}

function isUnseen(item: FlintItem, seenEventIds: Record<string, string>): boolean {
  return flintItemHasUnseen(item, seenEventIds[item.id]);
}

function compareGroupItems(
  group: FlintItemGroupId,
  seenEventIds: Record<string, string>,
  now: number,
): (left: FlintItem, right: FlintItem) => number {
  if (group === 'snoozed') {
    return (left, right) =>
      (timeOf(left.snoozedUntil) ?? now) - (timeOf(right.snoozedUntil) ?? now)
      || compareActivityDesc(left, right);
  }
  if (group === 'stale') {
    return (left, right) => activityOf(left) - activityOf(right) || right.number - left.number;
  }
  return (left, right) =>
    Number(isUnseen(right, seenEventIds)) - Number(isUnseen(left, seenEventIds))
    || compareActivityDesc(left, right);
}

/**
 * Group, order, and drop empty groups. Snoozed and stale appear only with
 * data; the caller decides which groups start folded.
 */
export function buildFlintItemGroups(
  items: FlintItem[],
  options: {
    now?: number;
    seenEventIds?: Record<string, string>;
    includeClosed?: boolean;
  } = {},
): FlintItemGroup[] {
  const now = options.now ?? Date.now();
  const seenEventIds = options.seenEventIds ?? {};
  const buckets = new Map<FlintItemGroupId, FlintItem[]>();

  for (const item of items) {
    const group = flintItemGroupOf(item, now);
    if (group === 'closed' && !options.includeClosed) continue;
    const bucket = buckets.get(group);
    if (bucket) bucket.push(item);
    else buckets.set(group, [item]);
  }

  const groups: FlintItemGroup[] = [];
  for (const id of FLINT_ITEM_GROUP_ORDER) {
    const bucket = buckets.get(id);
    if (!bucket || bucket.length === 0) continue;
    groups.push({ id, items: [...bucket].sort(compareGroupItems(id, seenEventIds, now)) });
  }
  return groups;
}

/** Items the human is actually blocking; snoozed/stale items are not. */
export function selectItemsNeedingOwner(items: FlintItem[], now: number = Date.now()): FlintItem[] {
  return items.filter(item => item.status === 'needs_you' && !isFuture(item.snoozedUntil, now));
}

/** The cross-project inbox tabs. */
export type FlintItemInboxFilter = 'needs_you' | 'in_progress' | 'waiting' | 'all';

export function matchesInboxFilter(item: FlintItem, filter: FlintItemInboxFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'needs_you') return item.status === 'needs_you';
  if (filter === 'in_progress') return item.status === 'in_progress';
  return item.status === 'waiting';
}

/** Search covers the fields a human would recognize, plus the item number. */
export function matchesItemSearch(
  item: FlintItem,
  query: string,
  ownerName: string | null,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    item.title,
    item.description,
    item.doneMeans,
    ownerName ?? '',
    `#${item.number}`,
    String(item.number),
  ].join('\n').toLowerCase();
  return haystack.includes(needle);
}

/** Unseen-dot lookup used by rows; keeps cursor semantics in one place. */
export function isItemUnseen(item: FlintItem, seenEventIds: Record<string, string>): boolean {
  return isUnseen(item, seenEventIds);
}
