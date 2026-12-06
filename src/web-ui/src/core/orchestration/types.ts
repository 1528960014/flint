/**
 * Flint Milestone 8 shared frontend contracts.
 *
 * These types mirror the M8B backend Rust IPC payloads 1:1 (`flint_item_*`,
 * `flint_turn_queue_*`, `flint_worker_*` Tauri commands and the
 * `flint://*` events). They are stable DTOs: add fields with defaults,
 * never narrow or repurpose a field already persisted by an older build.
 */

import type { QueuedComposerDraft } from '@/shared/types/composerDraft';

export type FlintItemStatus =
  | 'planned'
  | 'in_progress'
  | 'needs_you'
  | 'waiting'
  | 'done'
  | 'cancelled';

export interface FlintItemQuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface FlintItemQuestion {
  id: string;
  prompt: string;
  /** Older hosts always send options; v3 may omit them for free-text-only asks. */
  options?: FlintItemQuestionOption[];
  /** v3: event that opened the question, so mail can be traced. */
  eventId?: string;
  /** v3: one-line version used in compact lists; falls back to `prompt`. */
  gist?: string;
  /** v3: several options may be selected before answering. */
  multi?: boolean;
}

export type FlintItemLinkKind =
  | 'worker'
  | 'pr'
  | 'url'
  | 'session'
  | 'worktree'
  | 'dispatch'
  | 'file'
  | 'automation';

export interface FlintItemLink {
  kind: FlintItemLinkKind;
  target: string;
  label?: string;
  status?: string;
}

export type FlintItemEventKind =
  | 'created'
  | 'comment'
  | 'status_changed'
  | 'asked'
  | 'answered'
  | 'linked'
  | 'worker_update'
  /** v3 spellings; the timeline maps both vocabulary sets. */
  | 'made'
  | 'commented'
  | 'status';

export type FlintItemEventAuthor = 'owner' | 'agent' | 'worker' | 'system';

/** v3 who-did-it shape. Older hosts send only the flat `author` string. */
export interface FlintItemActor {
  kind?: FlintItemEventAuthor;
  id?: string;
  name?: string;
  sessionId?: string | null;
  workerId?: string | null;
  workspacePath?: string | null;
}

/** v3 delivery state for owner-directed mail. Unknown values degrade to null. */
export type FlintItemMailState = 'none' | 'pending' | 'delivered' | 'failed' | 'read';

/** Where an item came from: a session, a dispatch, or a plain workspace. */
export interface FlintItemOrigin {
  sessionId?: string | null;
  workspacePath?: string | null;
  name?: string;
  assistantId?: string;
}

/**
 * One image attached to an item comment. `path` is the durable host-side
 * attachment path after the backend claim; `dataUrl` only rides the outgoing
 * request (and browser-preview fallback) and is never needed again after the
 * event is written.
 */
export interface FlintItemCommentImage {
  path?: string;
  dataUrl?: string;
  name: string;
  bytes: number;
  mime: string;
}

export interface FlintItemEvent {
  id: string;
  itemId: string;
  seq: number;
  kind: FlintItemEventKind;
  /** v3 may carry only `actor`; every consumer resolves a fallback author. */
  author?: FlintItemEventAuthor;
  body: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
  /** v3 actor projection (`actor_json` on the wire). */
  actor?: FlintItemActor | string | null;
  /** v3 human summary, e.g. "moved to waiting"; overrides derived copy. */
  action?: string;
  /** v3 mail delivery state for this event. */
  mail?: FlintItemMailState | null;
}

/**
 * Defensive projection of an event's `metadata`. Unknown host fields and
 * future shapes must degrade, never throw: every field is optional and
 * individually guarded.
 */
export interface FlintItemEventMetadataImages {
  images?: FlintItemCommentImage[];
}

export function flintItemEventImages(event: Pick<FlintItemEvent, 'metadata'>): FlintItemCommentImage[] {
  const raw = event.metadata?.images;
  if (!Array.isArray(raw)) return [];
  const images: FlintItemCommentImage[] = [];
  for (const candidate of raw) {
    if (typeof candidate !== 'object' || candidate === null) continue;
    const record = candidate as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : '';
    if (!name) continue;
    images.push({
      path: typeof record.path === 'string' ? record.path : undefined,
      dataUrl: typeof record.dataUrl === 'string' ? record.dataUrl : undefined,
      name,
      bytes: typeof record.bytes === 'number' ? record.bytes : 0,
      mime: typeof record.mime === 'string' ? record.mime : 'application/octet-stream',
    });
  }
  return images;
}

/** Optional `flint://turn-queue-updated` marker: this prompt is host machinery, not owner mail. */
export type FlintQueuedPromptOrigin =
  | 'flint_item'
  | 'flint_bg_job'
  | 'flint-super-agent-delivery'
  | 'flint-chief-delegation';

export function isSystemWakeupOrigin(origin?: string | null): boolean {
  return (
    origin === 'flint_item'
    || origin === 'flint_bg_job'
    || origin === 'flint-super-agent-delivery'
    || origin === 'flint-chief-delegation'
  );
}

/** One paged read of an item's events. Older hosts return a bare array. */
export interface FlintItemEventsPage {
  events: FlintItemEvent[];
  /** Opaque cursor; absent means the host returned the full log. */
  nextCursor?: string;
}

export interface FlintItem {
  id: string;
  number: number;
  version: number;
  title: string;
  description: string;
  doneMeans: string;
  status: FlintItemStatus;
  waitingNote?: string | null;
  workspacePath?: string | null;
  sessionId?: string | null;
  questions: FlintItemQuestion[];
  links: FlintItemLink[];
  createdAt: string;
  updatedAt: string;
  /** v3: actor currently owning the work. Older hosts omit it. */
  owner?: FlintItemActor | string | null;
  /** v3: actor that opened the item. */
  madeBy?: FlintItemActor | string | null;
  /** v3: workspace/session/dispatch provenance. */
  origin?: FlintItemOrigin | string | null;
  /** v3: outcome note written on close. */
  closeNote?: string | null;
  /** v3: when the item entered `waiting`. */
  waitingAt?: string | null;
  /** v3: event id of the ask that put the item in `needs_you`. */
  waitingAskEventId?: string | null;
  /** v3: newest event not authored by the item owner; the unseen baseline. */
  othersLastEventId?: string | null;
  /** v3: item is hidden from active groups until this instant. */
  snoozedUntil?: string | null;
  /** v3: newest event id in the log. */
  lastEventId?: string | null;
  /** v3: owner-mail delivery state. */
  mailState?: FlintItemMailState | null;
}

export type FlintWorkerStatus =
  | 'starting'
  | 'working'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'stopped';

export interface FlintBackgroundWorker {
  id: string;
  title: string;
  status: FlintWorkerStatus;
  itemId?: string | null;
  sessionId?: string | null;
  workspaceId?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  engine?: string | null;
  lastReport?: string | null;
  startedAt: string;
  updatedAt: string;
}

export type BackgroundWorkerRowStatus = FlintWorkerStatus | 'queued' | 'ready_for_approval' | 'merged' | 'cancelled';

export interface BackgroundWorkerRow extends Omit<FlintBackgroundWorker, 'status'> {
  status: BackgroundWorkerRowStatus;
  canSteer: boolean;
  canStop: boolean;
}

export type FlintBackgroundJobStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface FlintBackgroundJob {
  id: string;
  sessionId: string;
  workspacePath: string;
  title: string;
  command: string;
  cwd: string;
  status: FlintBackgroundJobStatus;
  exitCode?: number | null;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string | null;
  logPath: string;
  lastOutputLine?: string | null;
  lineCount: number;
  onCompletePrompt?: string | null;
  wakeOnComplete: boolean;
  dismissed: boolean;
}

export interface FlintBackgroundJobDetail extends FlintBackgroundJob {
  tailLines: string[];
}

export type PromptDeliveryMode = 'steer' | 'queue';

export type QueuedPromptStatus = 'pending' | 'injected' | 'dispatched' | 'cancelled';

export interface QueuedPromptMessage {
  id: string;
  sessionId: string;
  content: string;
  mode: PromptDeliveryMode;
  createdAt: string;
  status: QueuedPromptStatus;
  composerDraft?: QueuedComposerDraft;
  /** Additive: item wakeups mark themselves so queue bars can filter them out. */
  origin?: FlintQueuedPromptOrigin;
}

/** Filter buckets offered by the right-side Items inspector. */
export type FlintItemFilter = 'open' | 'all' | 'needs_you';

const ACTOR_KINDS: readonly FlintItemEventAuthor[] = ['owner', 'agent', 'worker', 'system'];

function actorString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Defensive v3 actor projection. Hosts serialize `owner`/`madeBy`/`actor` as
 * JSON objects, occasionally as a plain display name. Unknown shapes become
 * null so no surface has to invent an owner.
 */
export function asFlintItemActor(value: unknown): FlintItemActor | null {
  if (typeof value === 'string') {
    const name = value.trim();
    return name ? { name } : null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const rawKind = record.kind;
  const kind = typeof rawKind === 'string' && ACTOR_KINDS.includes(rawKind as FlintItemEventAuthor)
    ? rawKind as FlintItemEventAuthor
    : undefined;
  const actor: FlintItemActor = {
    ...(kind ? { kind } : {}),
    ...(actorString(record, 'id') ? { id: actorString(record, 'id') } : {}),
    ...(actorString(record, 'name') ? { name: actorString(record, 'name') } : {}),
    ...(actorString(record, 'sessionId') ? { sessionId: actorString(record, 'sessionId') } : {}),
    ...(actorString(record, 'workerId') ? { workerId: actorString(record, 'workerId') } : {}),
    ...(actorString(record, 'workspacePath') ? { workspacePath: actorString(record, 'workspacePath') } : {}),
  };
  return Object.keys(actor).length > 0 ? actor : null;
}

function originActor(origin: FlintItem['origin']): FlintItemActor | null {
  if (typeof origin !== 'object' || origin === null) return null;
  const actor: FlintItemActor = {
    kind: 'agent',
    ...(origin.sessionId ? { sessionId: origin.sessionId } : {}),
    ...(origin.workspacePath ? { workspacePath: origin.workspacePath } : {}),
    ...(origin.name?.trim() ? { name: origin.name.trim() } : {}),
  };
  return Object.keys(actor).length > 1 ? actor : null;
}

/** Explicit owner, else maker, else origin; never a synthesized name. */
export function flintItemOwner(item: Pick<FlintItem, 'owner' | 'madeBy' | 'origin'>): FlintItemActor | null {
  return asFlintItemActor(item.owner) ?? asFlintItemActor(item.madeBy) ?? originActor(item.origin);
}

/** v3 actor for an event, with the legacy flat author as the kind fallback. */
export function flintItemEventActor(event: Pick<FlintItemEvent, 'actor' | 'author'>): FlintItemActor {
  const actor = asFlintItemActor(event.actor);
  if (actor) return actor;
  return event.author ? { kind: event.author } : { kind: 'system' };
}

/** Short session reference used when an owner has no display name. */
export function flintItemActorRef(actor: FlintItemActor | null): string | null {
  const raw = actor?.sessionId ?? actor?.workerId ?? actor?.id;
  if (!raw) return null;
  return raw.length > 12 ? raw.slice(-8) : raw;
}

/** Session this item belongs to, from the actor chain or the legacy field. */
export function flintItemSessionRef(
  item: Pick<FlintItem, 'owner' | 'madeBy' | 'origin' | 'sessionId'>,
): string | null {
  const owner = flintItemOwner(item);
  const origin = typeof item.origin === 'object' && item.origin !== null ? item.origin : null;
  return owner?.sessionId ?? origin?.sessionId ?? item.sessionId ?? null;
}

/** One-line needs-you copy for compact rows; null when no question is open. */
export function flintItemQuestionGist(
  item: Pick<FlintItem, 'questions'>,
): string | null {
  const question = item.questions[0];
  if (!question) return null;
  const gist = question.gist?.trim() || question.prompt.trim();
  return gist || null;
}

/** Newest activity the owner has not authored; the unseen-cursor baseline. */
export function flintItemActivityCursor(
  item: Pick<FlintItem, 'othersLastEventId' | 'lastEventId'>,
): string | null {
  return item.othersLastEventId ?? item.lastEventId ?? null;
}

export function flintItemHasUnseen(
  item: Pick<FlintItem, 'othersLastEventId' | 'lastEventId'>,
  seenEventId: string | undefined,
): boolean {
  const cursor = flintItemActivityCursor(item);
  return cursor !== null && cursor !== seenEventId;
}

/** True for statuses that still need work on the owner's behalf. */
export function isFlintItemOpen(status: FlintItemStatus): boolean {
  return status !== 'done' && status !== 'cancelled';
}

/**
 * Needs-you means the assistant is blocked on the human. v3 hosts may not send
 * structured questions for every ask, so status alone is the contract; the
 * decision card renders only when questions exist.
 */
export function flintItemNeedsYou(item: Pick<FlintItem, 'status'>): boolean {
  return item.status === 'needs_you';
}
