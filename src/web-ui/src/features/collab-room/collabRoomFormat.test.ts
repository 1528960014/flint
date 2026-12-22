import { describe, expect, it } from 'vitest';
import type { CollabTimelineItem, MemberRecord, MountedAgentInfo } from './types';
import {
  asChatData,
  avatarInitial,
  buildReplyPreview,
  calendarDayDiff,
  computeMentionTrigger,
  dayKey,
  excerptOf,
  filterMentionTargets,
  findBusyAgent,
  findVerifiedAgent,
  formatDayDivider,
  formatMessageTime,
  formatRelativeActiveTime,
  MESSAGE_MERGE_WINDOW_MS,
  normalizeEpochMs,
  resolveImplicitMentions,
  resolveMessageIdentity,
  shouldMergeWithPrevious,
} from './collabRoomFormat';

const t = (key: string) => key;

describe('formatRelativeActiveTime', () => {
  const NOW = 1_700_000_000_000;

  it('labels fresh timestamps as just now and minutes/hours ago', () => {
    expect(formatRelativeActiveTime(NOW - 20_000, NOW, t)).toBe('collabRoom.activity.justNow');
    expect(formatRelativeActiveTime(NOW - 5 * MINUTE, NOW, t)).toBe('collabRoom.activity.minutesAgo');
    expect(formatRelativeActiveTime(NOW - 90 * MINUTE, NOW, t)).toBe('collabRoom.activity.hoursAgo');
  });

  it('caps the relative range at days then falls back to a short date', () => {
    expect(formatRelativeActiveTime(NOW - 3 * 24 * HOUR, NOW, t)).toBe('collabRoom.activity.daysAgo');
    const older = formatRelativeActiveTime(NOW - 30 * 24 * HOUR, NOW, t);
    expect(older).not.toContain('collabRoom.activity');
    expect(older.length).toBeGreaterThan(0);
  });

  it('scales epoch-seconds timestamps defensively', () => {
    // 1_700_000_000 seconds === 1_700_000_000_000 ms -> "just now".
    expect(formatRelativeActiveTime(1_700_000_000, NOW, t)).toBe('collabRoom.activity.justNow');
  });
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function item(overrides?: Partial<CollabTimelineItem>): CollabTimelineItem {
  return {
    eventId: 'evt_1',
    roomId: 'rm_1',
    epoch: 1,
    senderDeviceId: 'dev_a',
    senderSeq: 1,
    hlc: '1:0000:dev_a',
    kind: 'chat.message',
    schemaVersion: 1,
    degraded: false,
    receivedAt: 1_700_000_000_000,
    payload: {
      schemaVersion: 1,
      kind: 'chat.message',
      data: { bodyMarkdown: 'hello', senderRole: 'human' },
    },
    ...overrides,
  };
}

function chatItem(
  bodyMarkdown: string,
  receivedAt: number,
  dataOverrides?: Record<string, unknown>,
  itemOverrides?: Partial<CollabTimelineItem>,
): CollabTimelineItem {
  return item({
    receivedAt,
    payload: {
      schemaVersion: 1,
      kind: 'chat.message',
      data: { bodyMarkdown, senderRole: "human", ...dataOverrides },
    },
    ...itemOverrides,
  });
}

const agent: MountedAgentInfo = {
  roomAgentId: 'dev_a:arch-1',
  principalId: 'dev_a',
  assistantId: 'arch-1',
  displayName: 'ArchBot',
  engineType: 'standard',
  roleTags: ['review'],
  accessTier: 'read_only',
  offlineAccessTier: 'observe',
  status: 'busy',
  priority: 1,
  allowProjectMemoryRead: false,
};
const members: MemberRecord[] = [
  {
    deviceId: 'dev_a',
    principalId: 'dev_a',
    x25519Pub: 'x',
    displayName: 'Alice',
    role: 'owner',
    active: true,
    joinedEpoch: 1,
    mountedAgents: [agent],
  },
  {
    deviceId: 'dev_b',
    principalId: 'dev_b',
    x25519Pub: 'x',
    displayName: 'Bob',
    role: 'member',
    active: true,
    joinedEpoch: 1,
    mountedAgents: [],
  },
];

describe('collabRoomFormat: message merging', () => {
  it("merges same-sender messages within the 5-minute window", () => {
    const t0 = 1_700_000_000_000;
    const a = chatItem("first", t0);
    const b = chatItem("second", t0 + MESSAGE_MERGE_WINDOW_MS - 1);
    expect(shouldMergeWithPrevious(a, asChatData(a.payload.data), b, asChatData(b.payload.data))).toBe(true);
  });

  it("does not merge beyond the window, across senders, roles, agents, or degraded rows", () => {
    const t0 = 1_700_000_000_000;
    const a = chatItem("first", t0);
    const late = chatItem("second", t0 + MESSAGE_MERGE_WINDOW_MS + 1);
    const otherSender = chatItem("second", t0 + MINUTE, {}, { senderDeviceId: "dev_b" });
    const agentMsg = chatItem("second", t0 + MINUTE, { senderRole: "agent", senderAgentId: "dev_a:arch-1" });
    const degraded = chatItem("second", t0 + MINUTE, {}, { degraded: true });
    const aChat = asChatData(a.payload.data);
    expect(shouldMergeWithPrevious(a, aChat, late, asChatData(late.payload.data))).toBe(false);
    expect(shouldMergeWithPrevious(a, aChat, otherSender, asChatData(otherSender.payload.data))).toBe(false);
    expect(shouldMergeWithPrevious(a, aChat, agentMsg, asChatData(agentMsg.payload.data))).toBe(false);
    expect(shouldMergeWithPrevious(a, aChat, degraded, asChatData(degraded.payload.data))).toBe(false);
  });

  it("normalizes epoch-seconds timestamps before checking the 5-minute merge window", () => {
    const t0Sec = 1_797_453_900;
    const a = chatItem("first", t0Sec);
    const within = chatItem("second", t0Sec + 299);
    const beyond = chatItem("third", t0Sec + 301);
    const aChat = asChatData(a.payload.data);
    expect(shouldMergeWithPrevious(a, aChat, within, asChatData(within.payload.data))).toBe(true);
    expect(shouldMergeWithPrevious(a, aChat, beyond, asChatData(beyond.payload.data))).toBe(false);
  });

  it("never merges messages across a local calendar midnight boundary even within 5 minutes", () => {
    const beforeMidnight = new Date(2026, 11, 16, 23, 58, 0).getTime();
    const afterMidnight = new Date(2026, 11, 17, 0, 1, 0).getTime();
    const a = chatItem("late night", beforeMidnight);
    const b = chatItem("next morning", afterMidnight);
    expect(shouldMergeWithPrevious(a, asChatData(a.payload.data), b, asChatData(b.payload.data))).toBe(false);
  });
});

describe('collabRoomFormat: day separators & time labels', () => {
  it("computes calendar day diffs across DST-safe local boundaries", () => {
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    expect(calendarDayDiff(yesterday.getTime(), now.getTime())).toBe(1);
    expect(calendarDayDiff(now.getTime(), now.getTime())).toBe(0);
  });

  it("labels today and yesterday via i18n keys and older days via locale dates", () => {
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const older = new Date(now);
    older.setDate(older.getDate() - 3);
    expect(formatDayDivider(now.getTime(), now.getTime(), t)).toBe('collabRoom.timeline.today');
    expect(formatDayDivider(yesterday.getTime(), now.getTime(), t)).toBe('collabRoom.timeline.yesterday');
    const olderLabel = formatDayDivider(older.getTime(), now.getTime(), t);
    expect(olderLabel).not.toBe('collabRoom.timeline.today');
    expect(olderLabel.length).toBeGreaterThan(0);
  });

  it("produces a stable HH:mm-style time label", () => {
    const label = formatMessageTime(new Date(2024, 0, 15, 9, 5).getTime());
    expect(label).toMatch(/^0?9:05$/);
  });

  it("normalizes epoch-seconds timestamps across day dividers, keys, and HH:mm labels", () => {
    const epochSec = 1_797_453_900; // 2026-12-17, never 1970-01-22
    const epochMs = epochSec * 1000;
    expect(normalizeEpochMs(epochSec)).toBe(epochMs);
    expect(normalizeEpochMs(epochMs)).toBe(epochMs);
    expect(normalizeEpochMs(0)).toBe(0);
    expect(dayKey(epochSec)).toBe(dayKey(epochMs));
    expect(formatMessageTime(epochSec)).toBe(formatMessageTime(epochMs));
    expect(formatDayDivider(epochSec, epochMs, t)).toBe('collabRoom.timeline.today');
    expect(formatDayDivider(epochSec, epochSec + 86_400, t)).toBe('collabRoom.timeline.yesterday');
    const olderLabel = formatDayDivider(epochSec, epochMs + 5 * 86_400_000, t);
    expect(olderLabel).not.toContain('1970');
    expect(olderLabel).toBe(formatDayDivider(epochMs, epochMs + 5 * 86_400_000, t));
  });
});

describe('collabRoomFormat: sender identity & verified agents', () => {
  it("resolves member labels and self flag", () => {
    const msg = chatItem("hi", Date.now(), {}, { senderDeviceId: "dev_b" });
    const identity = resolveMessageIdentity(msg, asChatData(msg.payload.data), members, "dev_a");
    expect(identity.senderLabel).toBe('Bob');
    expect(identity.isSelf).toBe(false);
    expect(identity.avatarText).toBe("B");
    const selfMsg = chatItem("hi", Date.now(), {}, { senderDeviceId: "dev_a" });
    const selfIdentity = resolveMessageIdentity(selfMsg, asChatData(selfMsg.payload.data), members, "dev_a");
    expect(selfIdentity.isSelf).toBe(true);
    expect(selfIdentity.isAgent).toBe(false);
  });

  it("only trusts agent badges backed by a mounted agent of the sender member", () => {
    const agentMsg = chatItem("reply", Date.now(), { senderRole: "agent", senderAgentId: "dev_a:arch-1" });
    const verified = resolveMessageIdentity(agentMsg, asChatData(agentMsg.payload.data), members, "dev_a");
    expect(verified.isAgent).toBe(true);
    expect(verified.isSelf).toBe(false);
    expect(verified.senderLabel).toBe('ArchBot');
    const spoofed = chatItem("reply", Date.now(), { senderRole: "agent", senderAgentId: "dev_b:fake" });
    const unverified = resolveMessageIdentity(spoofed, asChatData(spoofed.payload.data), members, "dev_a");
    expect(unverified.isAgent).toBe(false);
    expect(findVerifiedAgent(asChatData(spoofed.payload.data), members[1])).toBeUndefined();
    const systemMsg = chatItem("notice", Date.now(), { senderRole: "system" }, { senderDeviceId: "dev_a" });
    expect(resolveMessageIdentity(systemMsg, asChatData(systemMsg.payload.data), members, "dev_a").isSelf).toBe(false);
    const unverifiedLocalAgent = chatItem(
      "dot reply",
      Date.now(),
      { senderRole: "agent", senderAgentId: "dev_a:dot-missing" },
      { senderDeviceId: "dev_a" },
    );
    expect(
      resolveMessageIdentity(unverifiedLocalAgent, asChatData(unverifiedLocalAgent.payload.data), members, "dev_a").isSelf,
    ).toBe(false);
  });

  it("never marks locally mounted external Dot webhook agents as self", () => {
    const dotAgent: MountedAgentInfo = {
      ...agent,
      roomAgentId: 'dev_a:dot-1',
      assistantId: 'dot-1',
      displayName: 'Dot-1 (Builder)',
      engineType: 'dot_webhook',
      roleTags: ['builder', 'dot'],
    };
    const dotMembers: MemberRecord[] = [
      { ...members[0], mountedAgents: [dotAgent] },
      members[1],
    ];
    const dotMsg = chatItem(
      "patch ready",
      1_797_453_900,
      { senderRole: "agent", senderAgentId: "dev_a:dot-1" },
      { senderDeviceId: "dev_a" },
    );
    const identity = resolveMessageIdentity(dotMsg, asChatData(dotMsg.payload.data), dotMembers, "dev_a");
    expect(identity.isAgent).toBe(true);
    expect(identity.isSelf).toBe(false);
    expect(identity.senderLabel).toBe('Dot-1 (Builder)');
  });

  it("derives avatar initials including CJK and falls back on empty labels", () => {
    expect(avatarInitial("alice")).toBe("A");
    expect(avatarInitial("\u5f20\u4e09")).toBe("\u5f20");
    expect(avatarInitial('')).toBe('·');
  });
});

describe('collabRoomFormat: reply previews', () => {
  it("resolves the quoted event with sender label and single-line excerpt", () => {
    const target = chatItem("deep  technical  content", 1_700_000_000_000, {}, { eventId: "evt_target", senderDeviceId: "dev_b" });
    const quote = chatItem("see above", 1_700_000_060_000, { replyToEventId: "evt_target" });
    const preview = buildReplyPreview(asChatData(quote.payload.data), id => (id === "evt_target" ? target : undefined), members, "dev_a", t);
    expect(preview && preview.senderLabel).toBe('Bob');
    expect(preview && preview.excerpt).toBe('deep technical content');
    expect(preview && preview.missing).toBe(false);
  });

  it("flags missing targets instead of throwing", () => {
    const quote = chatItem("see above", 1_700_000_060_000, { replyToEventId: "evt_gone" });
    const preview = buildReplyPreview(asChatData(quote.payload.data), () => undefined, members, "dev_a", t);
    expect(preview && preview.missing).toBe(true);
    expect(preview && preview.excerpt).toBe('collabRoom.message.replyMissing');
  });

  it("returns null when the message quotes nothing", () => {
    const plain = chatItem("plain", 1_700_000_000_000);
    expect(buildReplyPreview(asChatData(plain.payload.data), () => undefined, members, "dev_a", t)).toBeNull();
  });

  it("collapses whitespace and truncates long bodies with an ellipsis", () => {
    expect(excerptOf('a\n\n b\t c')).toBe('a b c');
    const long = Array.from({ length: 200 }, (_, i) => String(i % 10)).join("");
    expect(excerptOf(long).length).toBeLessThanOrEqual(121);
    expect(excerptOf(long).endsWith('\u2026')).toBe(true);
  });
});

describe('collabRoomFormat: @ mention triggers', () => {
  it("detects @ at text start and after whitespace, with the typed query", () => {
    expect(computeMentionTrigger("@", 1)).toEqual({ query: "", triggerStart: 0, caret: 1 });
    expect(computeMentionTrigger("@arc", 4)).toEqual({ query: "arc", triggerStart: 0, caret: 4 });
    expect(computeMentionTrigger("hi @arc", 7)).toEqual({ query: "arc", triggerStart: 3, caret: 7 });
  });

  it("rejects mid-word @, whitespace-terminated tokens, and pre-caret @", () => {
    expect(computeMentionTrigger("a@b", 3)).toBeNull();
    expect(computeMentionTrigger("@arch done", 10)).toBeNull();
    expect(computeMentionTrigger("@arch", 0)).toBeNull();
  });

  it("filters targets by display name or room agent id, case-insensitively", () => {
    expect(filterMentionTargets([agent], '').length).toBe(1);
    expect(filterMentionTargets([agent], 'arch')[0].displayName).toBe('ArchBot');
    expect(filterMentionTargets([agent], 'ARCHBOT')[0].displayName).toBe('ArchBot');
    expect(filterMentionTargets([agent], 'dev_a:arch')[0].roomAgentId).toBe('dev_a:arch-1');
    expect(filterMentionTargets([agent], 'zzz')).toEqual([]);
  });

  it("resolves natural @mentions by name, slug, or unique prefix and falls back to default responder", () => {
    const dot1: MountedAgentInfo = {
      ...agent,
      roomAgentId: 'dev_a:dot1',
      assistantId: 'dot1',
      endpointSlug: 'dot1',
      displayName: 'Dot-1 (Builder)',
      engineType: 'dot_webhook',
    };
    const bear: MountedAgentInfo = {
      ...agent,
      roomAgentId: 'dev_a:bear',
      assistantId: 'bear',
      displayName: '小熊',
    };
    const pool = [agent, dot1, bear];

    // Exact displayName & slug matching without clicking chips
    expect(resolveImplicitMentions('@dot1 check build', pool, []).map(m => m.roomAgentId)).toEqual(['dev_a:dot1']);
    expect(resolveImplicitMentions('hi @小熊 帮我看下', pool, []).map(m => m.roomAgentId)).toEqual(['dev_a:bear']);
    expect(resolveImplicitMentions('@Dot-1 (Builder) ping', pool, []).map(m => m.roomAgentId)).toEqual(['dev_a:dot1']);

    // Unique prefix matching
    expect(resolveImplicitMentions('@dot ping', pool, []).map(m => m.roomAgentId)).toEqual(['dev_a:dot1']);

    // Fallback to default responder only when no explicit/textual mention is present
    expect(resolveImplicitMentions('你好', pool, [], 'dev_a:bear').map(m => m.roomAgentId)).toEqual(['dev_a:bear']);
    expect(resolveImplicitMentions('@dot1 hi', pool, [], 'dev_a:bear').map(m => m.roomAgentId)).toEqual(['dev_a:dot1']);
    expect(resolveImplicitMentions('你好', pool, []).length).toBe(0);
  });
});

describe('collabRoomFormat: busy agents', () => {
  it("finds the first busy agent and ignores idle ones", () => {
    expect(findBusyAgent([agent]) && findBusyAgent([agent])!.displayName).toBe('ArchBot');
    expect(findBusyAgent([{ ...agent, status: 'idle' }])).toBeUndefined();
  });
});

