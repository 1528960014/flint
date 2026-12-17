/**
 * Pure formatting / view-model helpers for the Collab Room message lane.
 *
 * Everything here is framework-free (no React) so it can be unit-tested
 * directly. React components in CollabMessageList / CollabComposer consume
 * these helpers instead of re-deriving sender identity, merge windows, day
 * separators, or reply excerpts.
 */

import type {
  ChatMessageData,
  CollabTimelineItem,
  MemberRecord,
  MentionTarget,
  MountedAgentInfo,
} from './types';

/** Minimal i18next-compatible translator surface used by collab-room UI. */
export type CollabTranslate = (key: string, options?: Record<string, unknown>) => string;

/** Messages from the same sender within this window render as one continuous block. */
export const MESSAGE_MERGE_WINDOW_MS = 5 * 60 * 1000;

/** Reply excerpts longer than this collapse with an ellipsis. */
export const REPLY_EXCERPT_MAX_CHARS = 120;

export function asChatData(data: Record<string, unknown>): ChatMessageData {
  return {
    threadId: typeof data.threadId === 'string' ? data.threadId : null,
    bodyMarkdown: typeof data.bodyMarkdown === 'string' ? data.bodyMarkdown : '',
    mentions: Array.isArray(data.mentions) ? (data.mentions as MentionTarget[]) : [],
    replyToEventId: typeof data.replyToEventId === 'string' ? data.replyToEventId : null,
    senderRole:
      data.senderRole === 'agent' || data.senderRole === 'system' ? data.senderRole : 'human',
    senderAgentId: typeof data.senderAgentId === 'string' ? data.senderAgentId : null,
    senderDisplayName: typeof data.senderDisplayName === 'string' ? data.senderDisplayName : null,
  };
}

export function extractError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : '';
}

/** Verified agent rule (anti-spoofing): the AI badge is shown ONLY when the
 * claimed senderAgentId exists in the sender member's mountedAgents. */
export function findVerifiedAgent(
  chat: ChatMessageData,
  senderMember: MemberRecord | undefined,
): MountedAgentInfo | undefined {
  if (chat.senderRole !== 'agent' || !chat.senderAgentId) return undefined;
  return senderMember?.mountedAgents.find(a => a.roomAgentId === chat.senderAgentId);
}

/** Epoch-seconds values (below 1e12, roughly year 2001 in ms) are scaled up to
 * milliseconds so Rust Unix-second timestamps (`receivedAt`, `updatedAt`) match
 * JS `Date` / `Date.now()` values across every formatting and merge helper. */
export function normalizeEpochMs(ts: number): number {
  if (!Number.isFinite(ts) || ts === 0) return ts;
  return Math.abs(ts) < 1e12 ? ts * 1000 : ts;
}

export function startOfLocalDay(ms: number): number {
  const d = new Date(normalizeEpochMs(ms));
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Whole calendar days between two timestamps (positive when to is later). */
export function calendarDayDiff(from: number, to: number): number {
  return Math.round((startOfLocalDay(to) - startOfLocalDay(from)) / 86_400_000);
}

export function dayKey(ms: number): string {
  return String(startOfLocalDay(ms));
}

/** Stable HH:mm label; empty string when Intl formatting is unavailable. */
export function formatMessageTime(receivedAt: number, now = receivedAt): string {
  const ms = normalizeEpochMs(receivedAt || now);
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return '';
  }
}

/** Today / yesterday via i18n; older days fall back to the locale long date. */
export function formatDayDivider(receivedAt: number, now: number, t: CollabTranslate): string {
  const receivedMs = normalizeEpochMs(receivedAt);
  const nowMs = normalizeEpochMs(now);
  const days = calendarDayDiff(receivedMs, nowMs);
  if (days <= 0) return t('collabRoom.timeline.today');
  if (days === 1) return t('collabRoom.timeline.yesterday');
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(new Date(receivedMs));
  } catch {
    return '';
  }
}

/** Relative "last active" label for room list rows. Epoch-seconds values
 * (1e12 boundary) are scaled up defensively before diffing against `now`. */
export function formatRelativeActiveTime(
  updatedAt: number,
  now: number,
  t: CollabTranslate,
): string {
  const ms = normalizeEpochMs(updatedAt);
  const deltaMs = Math.max(0, normalizeEpochMs(now) - ms);
  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 1) return t('collabRoom.activity.justNow');
  if (minutes < 60) return t('collabRoom.activity.minutesAgo', { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('collabRoom.activity.hoursAgo', { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return t('collabRoom.activity.daysAgo', { count: days });
  try {
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(ms));
  } catch {
    return '';
  }
}

export interface CollabMessageIdentity {
  chat: ChatMessageData;
  senderMember: MemberRecord | undefined;
  verifiedAgent: MountedAgentInfo | undefined;
  isAgent: boolean;
  isSelf: boolean;
  senderLabel: string;
  avatarText: string;
}

/** Resolve sender identity layers for one timeline chat item. */
export function resolveMessageIdentity(
  item: CollabTimelineItem,
  chat: ChatMessageData,
  members: MemberRecord[],
  localDeviceId: string,
): CollabMessageIdentity {
  const senderMember = members.find(m => m.deviceId === item.senderDeviceId);
  const verifiedAgent = findVerifiedAgent(chat, senderMember);
  const isAgent = Boolean(verifiedAgent);
  const senderRole = chat.senderRole ?? 'human';
  const isSelf = !isAgent && senderRole === 'human' && item.senderDeviceId === localDeviceId;
  const senderLabel = verifiedAgent
    ? verifiedAgent.displayName
    : (senderMember?.displayName ||
       chat.senderDisplayName ||
       item.senderDeviceId.slice(0, 8));
  return {
    chat,
    senderMember,
    verifiedAgent,
    isAgent,
    isSelf,
    senderLabel,
    avatarText: avatarInitial(senderLabel),
  };
}

/** First grapheme of a label, upper-cased, for the avatar disc. */
export function avatarInitial(label: string): string {
  const first = Array.from(label.trim())[0];
  return first ? first.toUpperCase() : '·';
}

/** Same sender + same identity + within the merge window => hide repeated head. */
export function shouldMergeWithPrevious(
  prev: CollabTimelineItem,
  prevChat: ChatMessageData | null,
  next: CollabTimelineItem,
  nextChat: ChatMessageData | null,
): boolean {
  if (!prevChat || !nextChat) return false;
  if (prev.degraded || next.degraded) return false;
  if (prev.senderDeviceId !== next.senderDeviceId) return false;
  const prevRole = prevChat.senderRole ?? 'human';
  const nextRole = nextChat.senderRole ?? 'human';
  if (prevRole !== nextRole) return false;
  if (prevChat.senderAgentId !== nextChat.senderAgentId) return false;
  if (dayKey(prev.receivedAt) !== dayKey(next.receivedAt)) return false;
  const delta = normalizeEpochMs(next.receivedAt) - normalizeEpochMs(prev.receivedAt);
  return delta >= 0 && delta <= MESSAGE_MERGE_WINDOW_MS;
}

/** Single-line excerpt for reply previews (collapses whitespace). */
export function excerptOf(body: string, max = REPLY_EXCERPT_MAX_CHARS): string {
  const collapsed = body.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= max) return collapsed;
  return Array.from(collapsed).slice(0, max).join('') + '…';
}

export interface CollabReplyPreview {
  eventId: string;
  senderLabel: string;
  excerpt: string;
  /** True when the target event is not present in the current filtered view. */
  missing: boolean;
}

/** Look up the reply target of a chat item against the visible timeline. */
export function buildReplyPreview(
  chat: ChatMessageData,
  findByEventId: (eventId: string) => CollabTimelineItem | undefined,
  members: MemberRecord[],
  localDeviceId: string,
  t: CollabTranslate,
): CollabReplyPreview | null {
  const targetId = chat.replyToEventId;
  if (!targetId) return null;
  const targetItem = findByEventId(targetId);
  if (!targetItem || targetItem.degraded) {
    return { eventId: targetId, senderLabel: '', excerpt: t('collabRoom.message.replyMissing'), missing: true };
  }
  const targetChat = asChatData(targetItem.payload.data);
  const identity = resolveMessageIdentity(targetItem, targetChat, members, localDeviceId);
  return {
    eventId: targetId,
    senderLabel: identity.senderLabel,
    excerpt: excerptOf(targetChat.bodyMarkdown),
    missing: false,
  };
}

/** Find the first mounted agent currently reporting busy status. */
export function findBusyAgent(agents: MountedAgentInfo[]): MountedAgentInfo | undefined {
  return agents.find(a => a.status === 'busy');
}

export interface CollabMentionTrigger {
  /** Text typed right after the @, used to filter targets. */
  query: string;
  /** Index of the @ character in the full value. */
  triggerStart: number;
  /** Caret position the trigger was computed from. */
  caret: number;
}

/** Detect an active @mention trigger: text before the caret must end with
 * `@` (or `@token`) that started at line start or after whitespace. */
export function computeMentionTrigger(value: string, caret: number): CollabMentionTrigger | null {
  const before = value.slice(0, Math.max(0, Math.min(caret, value.length)));
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!match) return null;
  return {
    query: match[1],
    triggerStart: caret - match[1].length - 1,
    caret,
  };
}

/** Case-insensitive substring filter over display name and room agent id. */
export function filterMentionTargets(
  agents: MountedAgentInfo[],
  query: string,
): MountedAgentInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return agents;
  return agents.filter(
    a => a.displayName.toLowerCase().includes(q) || a.roomAgentId.toLowerCase().includes(q),
  );
}
