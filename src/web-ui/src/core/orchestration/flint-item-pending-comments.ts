/**
 * flint-item-pending-comments — per-item FIFO optimistic comment queue.
 *
 * Mirrors Orca's `bot-item-pending-comments.ts`: comments append optimistically
 * to their item's queue (module-level store + `useSyncExternalStore`), deliver
 * one at a time through the unified orchestration API, and reconcile against
 * committed events by `eventId` → `requestId` → fallback text+image count so a
 * slow or duplicated IPC response never double-posts.
 *
 * Failure keeps the entry with a one-click retry; `mayHaveArrived` marks the
 * ambiguous case where the transport could have committed the write but the
 * response was lost (no `requestId` to dedupe on). Leaving the item never loses
 * the queue — the store outlives the component.
 */

import { useSyncExternalStore } from 'react';
import { getActiveSurfaceId, onSurfaceActivated, surfaceScopedKey, type DeviceSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import { orchestrationApi } from './orchestrationApi';
import type { FlintItemCommentImage, FlintItemEvent } from './types';
import { flintItemEventImages } from './types';

export interface FlintItemPendingComment {
  /** Client-side identity; stable across retries. */
  key: string;
  itemId: string;
  body: string;
  questionId?: string;
  images: FlintItemCommentImage[];
  /** Idempotency key sent with every delivery attempt of this comment. */
  requestId: string;
  createdAt: string;
  /** Set when delivery failed at least once. */
  failed: boolean;
  /**
   * The transport could have committed the write before failing (timeout after
   * send). Retry is still safe — the host dedupes by `requestId` — but the UI
   * must not promise the comment is absent.
   */
  mayHaveArrived?: boolean;
  /** Committed event id once reconciliation observed the write. */
  eventId?: string;
}

/** Caller contract: how a refused optimistic comment returns its text home. */
export interface FlintPendingCommentHooks {
  /** Called when an optimistic comment must leave the queue (question refused). */
  returnText?: (body: string, images: FlintItemCommentImage[]) => void;
}

const queues = new Map<string, FlintItemPendingComment[]>();
const listeners = new Set<() => void>();
const inFlight = new Set<string>();
const hooks = new Map<string, FlintPendingCommentHooks>();

/**
 * Notified when a pending comment commits so the unified orchestration store
 * can fold the confirmed event into its live log. Registered by the store
 * module (one direction only: this module never imports the store).
 */
let committedSink: ((surfaceId: DeviceSurfaceId, itemId: string, event: FlintItemEvent) => void) | null = null;

/** Register the committed-event sink (the orchestration store does this once). */
export function setPendingCommentEventSink(sink: typeof committedSink): void {
  committedSink = sink;
}

let counter = 0;
function nextKey(): string {
  counter += 1;
  return `pending-${Date.now().toString(36)}-${counter}`;
}

function emitChange(): void {
  for (const listener of listeners) listener();
}

function setQueue(itemId: string, rows: FlintItemPendingComment[], surfaceId = getActiveSurfaceId()): void {
  const key = surfaceScopedKey(surfaceId, itemId);
  if (rows.length === 0) queues.delete(key);
  else queues.set(key, rows);
  emitChange();
}

export function subscribePendingComments(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Snapshot for one item's FIFO; identity-stable between mutations. */
export function getPendingComments(itemId: string, surfaceId = getActiveSurfaceId()): FlintItemPendingComment[] {
  return queues.get(surfaceScopedKey(surfaceId, itemId)) ?? EMPTY;
}

const EMPTY: FlintItemPendingComment[] = [];

/** React hook: the optimistic tail of one item's activity list. */
export function useItemPendingComments(itemId: string): FlintItemPendingComment[] {
  const surfaceId = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceId, getActiveSurfaceId);
  return useSyncExternalStore(
    subscribePendingComments,
    () => getPendingComments(itemId, surfaceId),
    () => EMPTY,
  );
}

/** Register per-item UI hooks (text return) while the detail pane is mounted. */
export function setPendingCommentHooks(itemId: string, itemHooks: FlintPendingCommentHooks): () => void {
  const key = surfaceScopedKey(getActiveSurfaceId(), itemId);
  hooks.set(key, itemHooks);
  return () => { if (hooks.get(key) === itemHooks) hooks.delete(key); };
}

export function enqueuePendingComment(input: {
  itemId: string;
  body: string;
  questionId?: string;
  images?: FlintItemCommentImage[];
}): void {
  const requestId = `req-${Date.now().toString(36)}-${nextKey()}`;
  const entry: FlintItemPendingComment = {
    key: nextKey(),
    itemId: input.itemId,
    body: input.body,
    ...(input.questionId !== undefined ? { questionId: input.questionId } : {}),
    images: input.images ?? [],
    requestId,
    createdAt: new Date().toISOString(),
    failed: false,
  };
  setQueue(input.itemId, [...getPendingComments(input.itemId), entry]);
  void deliver(entry);
}

async function deliver(entry: FlintItemPendingComment): Promise<void> {
  if (inFlight.has(entry.key)) return;
  const surfaceId = getActiveSurfaceId();
  inFlight.add(entry.key);
  try {
    const event = await orchestrationApi.itemComment({
      itemId: entry.itemId,
      body: entry.body,
      author: 'owner',
      ...(entry.questionId !== undefined ? { questionId: entry.questionId } : {}),
      requestId: entry.requestId,
      ...(entry.images.length > 0 ? { images: entry.images } : {}),
    });
    if (event) commit(entry, event, surfaceId);
    else fail(entry, false, surfaceId);
  } catch {
    // Ambiguous only if the request actually left: the host may have committed
    // it before the response was lost. Retry stays safe via requestId.
    fail(entry, true, surfaceId);
  } finally {
    inFlight.delete(entry.key);
  }
}

/** Reconcile one committed event against the optimistic tail. */
export function reconcilePendingComment(itemId: string, event: FlintItemEvent, surfaceId = getActiveSurfaceId()): void {
  if (event.kind !== 'comment' && event.kind !== 'answered') return;
  const queue = getPendingComments(itemId, surfaceId);
  const requestId = event.metadata?.requestId;
  const index = queue.findIndex(entry =>
    entry.eventId === event.id
    || (typeof requestId === 'string'
      ? entry.requestId === requestId
      : entry.body === event.body && entry.images.length === flintItemEventImages(event).length && !entry.failed));
  if (index === -1) return;
  setQueue(itemId, queue.filter((_, i) => i !== index), surfaceId);
}

/**
 * A committed event stream replace (paged load). Any pending entry the stream
 * already contains by requestId/eventId/text leaves the optimistic queue.
 */
export function reconcilePendingCommentsWithEvents(itemId: string, events: FlintItemEvent[], surfaceId = getActiveSurfaceId()): void {
  for (const event of events) reconcilePendingComment(itemId, event, surfaceId);
}

function commit(entry: FlintItemPendingComment, event: FlintItemEvent, surfaceId: DeviceSurfaceId): void {
  const queue = getPendingComments(entry.itemId, surfaceId);
  setQueue(entry.itemId, queue.filter(candidate => candidate.key !== entry.key), surfaceId);
  committedSink?.(surfaceId, entry.itemId, event);
}

function fail(entry: FlintItemPendingComment, mayHaveArrived: boolean, surfaceId: DeviceSurfaceId): void {
  const queue = getPendingComments(entry.itemId, surfaceId);
  const index = queue.findIndex(candidate => candidate.key === entry.key);
  if (index === -1) return;
  const next = [...queue];
  next[index] = { ...entry, failed: true, ...(mayHaveArrived ? { mayHaveArrived: true } : {}) };
  setQueue(entry.itemId, next, surfaceId);
}

/** One-click retry of a failed comment. */
export function retryPendingComment(itemId: string, key: string): void {
  const queue = getPendingComments(itemId);
  const entry = queue.find(candidate => candidate.key === key);
  if (!entry || inFlight.has(entry.key)) return;
  setQueue(itemId, queue.map(candidate => candidate.key === key
    ? { ...candidate, failed: false, mayHaveArrived: undefined }
    : candidate));
  void deliver({ ...entry, failed: false });
}

/**
 * Remove an optimistic comment and hand its text (and images) back to the
 * caller — the composer — so the user's draft is never lost to a refusal.
 */
export function discardPendingComment(itemId: string, key: string): void {
  const queue = getPendingComments(itemId);
  const entry = queue.find(candidate => candidate.key === key);
  if (!entry) return;
  setQueue(itemId, queue.filter(candidate => candidate.key !== key));
  if (entry.mayHaveArrived) return;
  hooks.get(surfaceScopedKey(getActiveSurfaceId(), itemId))?.returnText?.(entry.body, entry.images);
}

/** Clear one item's optimistic state (item removed / tests). */
export function clearPendingComments(itemId: string): void {
  if (getPendingComments(itemId).length) setQueue(itemId, []);
  hooks.delete(surfaceScopedKey(getActiveSurfaceId(), itemId));
}

/** Test-only seeding of one item's optimistic queue (deterministic reconcile tests). */
export function setQueueForTest(itemId: string, rows: FlintItemPendingComment[]): void {
  setQueue(itemId, rows);
}
