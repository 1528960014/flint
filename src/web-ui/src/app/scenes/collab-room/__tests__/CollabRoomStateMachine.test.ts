// @vitest-environment jsdom
import { act, createElement } from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CollabRoomApiClient } from '@/infrastructure/api/service-api/CollabRoomAPI';
import { CollabRoomWorkspace } from '@/features/collab-room/CollabRoomWorkspace';
import {
  asChatData,
  avatarInitial,
  buildReplyPreview,
  calendarDayDiff,
  computeMentionTrigger,
  dayKey,
  filterMentionTargets,
  findVerifiedAgent,
  formatDayDivider,
  formatMessageTime,
  formatRelativeActiveTime,
  MESSAGE_MERGE_WINDOW_MS,
  normalizeEpochMs,
  resolveMessageIdentity,
  shouldMergeWithPrevious,
} from '@/features/collab-room/collabRoomFormat';
import {
  buildDotMountParams,
  detectTrippedBreakerInTimeline,
  DOT_ENGINE_TYPE,
  dotThreadPartitionKey,
  findMountedDotAgent,
  getMentionableAgents,
  isDotActivelyMounted,
  isDotWebhookAgent,
  resolveDotSubscriptionState,
  resolveMountedDotRole,
  validateDotEndpointSlug,
} from '@/features/collab-room/collabDotHelpers';
import type {
  CollabDotProgressEvent,
  CollabRoomConnectionSnapshot,
  CollabRoomDetailResponse,
  CollabRoomSummary,
  CollabTimelineItem,
  DotBridgeStatus,
  DotEndpointView,
  MemberRecord,
  MountedAgentInfo,
  PeerPresence,
} from '@/features/collab-room/types';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const i18nMocks = vi.hoisted(() => ({
  t: (key: string) => key,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: i18nMocks.t }),
  initReactI18next: { type: '3rdParty', init: vi.fn() },
}));

const t = (key: string, options?: Record<string, unknown>) =>
  options ? `${key}:${JSON.stringify(options)}` : key;

function makeAgent(overrides?: Partial<MountedAgentInfo>): MountedAgentInfo {
  return {
    roomAgentId: 'dev_alice:dot-builder',
    principalId: 'dev_alice',
    assistantId: 'dot-builder',
    displayName: 'Dot Builder',
    engineType: DOT_ENGINE_TYPE,
    roleTags: ['builder', 'dot'],
    accessTier: 'read_only',
    offlineAccessTier: 'observe',
    status: 'idle',
    priority: 100,
    allowProjectMemoryRead: false,
    rolePreset: 'builder',
    endpointSlug: 'dot-builder',
    ...overrides,
  };
}

function makeChatItem(
  eventId: string,
  receivedAt: number,
  dataOverrides?: Record<string, unknown>,
  itemOverrides?: Partial<CollabTimelineItem>,
): CollabTimelineItem {
  return {
    eventId,
    roomId: 'rm_moat_001',
    epoch: 1,
    senderDeviceId: 'dev_alice',
    senderSeq: 1,
    hlc: `${receivedAt}:0000:dev_alice`,
    kind: 'chat.message',
    schemaVersion: 1,
    degraded: false,
    receivedAt,
    payload: {
      schemaVersion: 1,
      kind: 'chat.message',
      data: {
        bodyMarkdown: 'hello room',
        senderRole: 'human',
        senderDisplayName: 'Alice',
        ...dataOverrides,
      },
    },
    ...itemOverrides,
  };
}

function makeRoomSummary(overrides?: Partial<CollabRoomSummary>): CollabRoomSummary {
  return {
    roomId: 'rm_moat_001',
    name: 'Moat Room',
    description: 'State machine regression room',
    projectSlug: 'flint',
    currentEpoch: 1,
    status: 'active',
    relayUrls: ['wss://relay.example.com/v2/room'],
    memberCount: 2,
    localDeviceId: 'dev_alice',
    createdAt: 1797000000,
    updatedAt: 1797000100,
    ...overrides,
  };
}

describe('CollabRoomStateMachine: timestamps, identity/isSelf, dual-Dot mention routing & reconnect convergence', () => {
  it('normalizes Unix seconds, Unix milliseconds, and parsed ISO strings without 1970 drift', () => {
    const iso = '2026-12-17T08:30:00.000Z';
    const isoMs = Date.parse(iso);
    const unixSecs = Math.floor(isoMs / 1000);

    expect(normalizeEpochMs(unixSecs)).toBe(unixSecs * 1000);
    expect(normalizeEpochMs(isoMs)).toBe(isoMs);
    expect(normalizeEpochMs(0)).toBe(0);
    expect(normalizeEpochMs(Number.NaN)).toBeNaN();

    // Rust Unix seconds vs JS milliseconds must produce identical local day keys and zero 1970 formatting.
    expect(dayKey(unixSecs)).toBe(dayKey(isoMs));
    expect(calendarDayDiff(unixSecs, isoMs)).toBe(0);
    expect(calendarDayDiff(unixSecs - 86_400, isoMs)).toBe(1);

    expect(formatDayDivider(unixSecs, isoMs, t)).toBe('collabRoom.timeline.today');
    expect(formatDayDivider(unixSecs - 86_400, isoMs, t)).toBe('collabRoom.timeline.yesterday');
    const olderDivider = formatDayDivider(unixSecs - 5 * 86_400, isoMs, t);
    expect(olderDivider).not.toContain('1970');
    expect(olderDivider.length).toBeGreaterThan(0);

    expect(formatMessageTime(unixSecs, isoMs)).toBe(formatMessageTime(isoMs, isoMs));
    expect(formatRelativeActiveTime(unixSecs - 15, isoMs, t)).toBe('collabRoom.activity.justNow');
    expect(formatRelativeActiveTime(unixSecs - 180, isoMs, t)).toBe(
      'collabRoom.activity.minutesAgo:{"count":3}',
    );
    expect(formatRelativeActiveTime(unixSecs - 7200, isoMs, t)).toBe(
      'collabRoom.activity.hoursAgo:{"count":2}',
    );

    // Merging across mixed Unix-second and millisecond timestamps stays within the 5-minute window.
    const prev = makeChatItem('evt_1', unixSecs);
    const withinWindow = makeChatItem('evt_2', isoMs + MESSAGE_MERGE_WINDOW_MS - 1_000);
    const outsideWindow = makeChatItem('evt_3', isoMs + MESSAGE_MERGE_WINDOW_MS + 1_000);
    expect(
      shouldMergeWithPrevious(prev, asChatData(prev.payload.data), withinWindow, asChatData(withinWindow.payload.data)),
    ).toBe(true);
    expect(
      shouldMergeWithPrevious(prev, asChatData(prev.payload.data), outsideWindow, asChatData(outsideWindow.payload.data)),
    ).toBe(false);
  });

  it('restricts isSelf strictly to local human senders, prevents spoofed agent badges, and routes dual-Dot mentions cleanly', () => {
    const dotBuilder = makeAgent({
      roomAgentId: 'dev_alice:dot-builder',
      assistantId: 'dot-builder',
      displayName: 'Dot Builder',
      rolePreset: 'builder',
      roleTags: ['builder', 'dot'],
      endpointSlug: 'dot-builder',
      accessTier: 'read_only',
    });
    const dotReviewer = makeAgent({
      roomAgentId: 'dev_alice:dot-reviewer',
      assistantId: 'dot-reviewer',
      displayName: 'Dot Reviewer',
      rolePreset: 'reviewer',
      roleTags: ['reviewer', 'dot'],
      endpointSlug: 'dot-reviewer',
      accessTier: 'read_only',
    });
    const mutedDot = makeAgent({
      roomAgentId: 'dev_alice:dot-muted',
      assistantId: 'dot-muted',
      displayName: 'Muted Dot',
      rolePreset: 'general',
      roleTags: ['general', 'dot'],
      endpointSlug: 'dot-muted',
      accessTier: 'observe',
    });
    const standardAssistant = makeAgent({
      roomAgentId: 'dev_bob:local-std',
      principalId: 'dev_bob',
      assistantId: 'local-std',
      displayName: 'Standard Helper',
      engineType: 'standard',
      roleTags: ['ops'],
      accessTier: 'observe',
      endpointSlug: null,
      rolePreset: null,
    });

    const members: MemberRecord[] = [
      {
        deviceId: 'dev_alice',
        principalId: 'dev_alice',
        x25519Pub: 'pub_alice',
        displayName: 'Alice',
        role: 'owner',
        active: true,
        joinedEpoch: 1,
        mountedAgents: [dotBuilder, dotReviewer, mutedDot],
      },
      {
        deviceId: 'dev_bob',
        principalId: 'dev_bob',
        x25519Pub: 'pub_bob',
        displayName: 'Bob',
        role: 'member',
        active: true,
        joinedEpoch: 1,
        mountedAgents: [standardAssistant],
      },
    ];

    // 1. Local human message => isSelf=true, isAgent=false
    const localHuman = makeChatItem('evt_h1', 1797000100, { senderRole: 'human' });
    const localHumanId = resolveMessageIdentity(
      localHuman,
      asChatData(localHuman.payload.data),
      members,
      'dev_alice',
    );
    expect(localHumanId.isSelf).toBe(true);
    expect(localHumanId.isAgent).toBe(false);
    expect(localHumanId.senderLabel).toBe('Alice');

    // 2. Local device mounted Dot agent => isSelf MUST be false, isAgent=true
    const localDotMsg = makeChatItem('evt_a1', 1797000110, {
      senderRole: 'agent',
      senderAgentId: dotBuilder.roomAgentId,
      bodyMarkdown: 'Builder patch ready',
    });
    const localDotId = resolveMessageIdentity(
      localDotMsg,
      asChatData(localDotMsg.payload.data),
      members,
      'dev_alice',
    );
    expect(localDotId.isSelf).toBe(false);
    expect(localDotId.isAgent).toBe(true);
    expect(localDotId.verifiedAgent?.roomAgentId).toBe('dev_alice:dot-builder');
    expect(localDotId.senderLabel).toBe('Dot Builder');

    // 3. System message sent from localDeviceId => isSelf MUST be false
    const systemMsg = makeChatItem('evt_s1', 1797000120, {
      senderRole: 'system',
      bodyMarkdown: 'Room epoch rotated',
    });
    const systemId = resolveMessageIdentity(
      systemMsg,
      asChatData(systemMsg.payload.data),
      members,
      'dev_alice',
    );
    expect(systemId.isSelf).toBe(false);
    expect(systemId.isAgent).toBe(false);

    // 4. Spoofed agent id not mounted on sender member => unverified, falls back to member displayName
    const spoofed = makeChatItem('evt_spoof', 1797000130, {
      senderRole: 'agent',
      senderAgentId: 'dev_bob:forged-agent',
    }, { senderDeviceId: 'dev_bob' });
    const spoofedChat = asChatData(spoofed.payload.data);
    expect(findVerifiedAgent(spoofedChat, members[1])).toBeUndefined();
    const spoofedId = resolveMessageIdentity(spoofed, spoofedChat, members, 'dev_alice');
    expect(spoofedId.isAgent).toBe(false);
    expect(spoofedId.isSelf).toBe(false);
    expect(spoofedId.senderLabel).toBe('Bob');

    // 5. Dual-Dot mention routing: muted (`observe`) Dot is excluded while active dual Dots & standard assistants stay mentionable.
    const mentionable = getMentionableAgents([dotBuilder, dotReviewer, mutedDot, standardAssistant]);
    expect(mentionable.map(a => a.roomAgentId)).toEqual([
      'dev_alice:dot-builder',
      'dev_alice:dot-reviewer',
      'dev_bob:local-std',
    ]);
    expect(isDotWebhookAgent(dotBuilder)).toBe(true);
    expect(isDotActivelyMounted(dotBuilder)).toBe(true);
    expect(isDotActivelyMounted(mutedDot)).toBe(false);
    expect(resolveMountedDotRole(dotReviewer)).toBe('reviewer');
    expect(findMountedDotAgent([dotBuilder, dotReviewer], 'DOT-REVIEWER')?.roomAgentId).toBe(
      'dev_alice:dot-reviewer',
    );
    expect(validateDotEndpointSlug('dot_builder-2')).toBe(true);
    expect(validateDotEndpointSlug('../escape')).toBe(false);

    // Mention trigger + filtering routes specifically between dual Dots.
    const trigger = computeMentionTrigger('Please ask @dot-rev', 'Please ask @dot-rev'.length);
    expect(trigger).toEqual({
      triggerStart: 11,
      caret: 19,
      query: 'dot-rev',
    });
    expect(filterMentionTargets(mentionable, trigger!.query).map(a => a.roomAgentId)).toEqual([
      'dev_alice:dot-reviewer',
    ]);

    // Safe Dot mount params omit bearerToken/signingSecret/URLs.
    const endpoint: DotEndpointView = {
      endpointSlug: 'dot-reviewer',
      displayName: 'Dot Reviewer',
      rolePreset: 'reviewer',
      workspaceHint: '/repo',
      branchHint: 'main',
      maxHops: 6,
      bearerToken: 'secret-token',
      signingSecret: 'secret-signing',
      enabled: true,
      updatedAt: 1797000000,
      localMcpUrl: 'http://127.0.0.1:18793/dot/dot-reviewer/mcp',
      publicMcpUrl: null,
      subscription: {
        endpointSlug: 'dot-reviewer',
        eventType: 'collab.message.created',
        callbackUrl: 'http://127.0.0.1:18793/dot/dot-reviewer/callback',
        subscriptionId: 'sub_dot_reviewer_01',
        status: 'active',
        liveness: 'expiring_soon',
        refreshBefore: 1797000600,
        secondsUntilRefresh: 600,
        lastError: null,
        updatedAt: 1797000000,
      },
    };
    const mountParams = buildDotMountParams('rm_moat_001', endpoint);
    expect(JSON.stringify(mountParams)).not.toContain('secret-token');
    expect(JSON.stringify(mountParams)).not.toContain('secret-signing');
    expect(mountParams.roleTags).toEqual(['reviewer', 'dot']);
    expect(resolveDotSubscriptionState(endpoint.subscription)).toBe('expiring_soon');

    // Reply preview resolves verified agent label and marks missing events cleanly.
    const timeline = new Map([[localDotMsg.eventId, localDotMsg]]);
    const replyPreview = buildReplyPreview(
      { bodyMarkdown: 'LGTM', replyToEventId: localDotMsg.eventId },
      id => timeline.get(id),
      members,
      'dev_alice',
      t,
    );
    expect(replyPreview).toEqual({
      eventId: localDotMsg.eventId,
      senderLabel: 'Dot Builder',
      excerpt: 'Builder patch ready',
      missing: false,
    });

    // Tripped hop breaker resets automatically when a subsequent human message arrives.
    const trippedNotice = makeChatItem('evt_trip', 1797000140, {
      senderRole: 'system',
      bodyMarkdown: 'Dot circuit-breaker tripped (6/6). Call collab_reset_thread_hops.',
    });
    expect(detectTrippedBreakerInTimeline([localDotMsg, trippedNotice])).toBe(true);
    expect(
      detectTrippedBreakerInTimeline([
        localDotMsg,
        trippedNotice,
        makeChatItem('evt_h_reset', 1797000150, { senderRole: 'human', bodyMarkdown: 'continue' }),
      ]),
    ).toBe(false);
    expect(dotThreadPartitionKey('rm_a', null)).toBe('rm_a::main');
    expect(dotThreadPartitionKey('rm_a', '  design  ')).toBe('rm_a::design');
  });

  it('has zero literal \\u00b7 escape sequences in collab-room source files and uses real middle-dot glyphs', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const collabDir = path.resolve(testDir, '../../../../features/collab-room');
    for (const fileName of [
      'CollabMessageList.tsx',
      'CollabRoomWorkspace.tsx',
      'collabRoomFormat.ts',
      'collabDotHelpers.ts',
    ]) {
      const content = readFileSync(path.join(collabDir, fileName), 'utf8');
      expect(content, `${fileName} must not emit literal \\u00b7`).not.toContain('\\\\u00b7');
      expect(content, `${fileName} must not contain raw \\u00b7 escape`).not.toContain('\\u00b7');
    }
    expect(avatarInitial('   ')).toBe('·');
  });

  describe('CollabRoomWorkspace reconnect, stale-response drop & message deduplication convergence', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });

    afterEach(() => {
      act(() => root.unmount());
      container.remove();
      vi.clearAllMocks();
    });

    it('drops stale out-of-order room snapshots, deduplicates repeated message events, and converges connection/presence state across disconnect/reconnect', async () => {
      let connectionListener: ((snapshot: CollabRoomConnectionSnapshot) => void) | null = null;
      let presenceListener: ((evt: { roomId: string; onlinePeers: PeerPresence[] }) => void) | null = null;
      let roomUpdatedListener: ((payload: { roomId: string }) => void) | null = null;
      let messageListener: ((item: CollabTimelineItem) => void) | null = null;
      let dotProgressListener: ((evt: CollabDotProgressEvent) => void) | null = null;

      const summary = makeRoomSummary({ roomId: 'rm_reconnect', name: 'Reconnect Room' });
      const baseMember: MemberRecord = {
        deviceId: 'dev_alice',
        principalId: 'dev_alice',
        x25519Pub: 'pub_alice',
        displayName: 'Alice',
        role: 'owner',
        active: true,
        joinedEpoch: 1,
        mountedAgents: [makeAgent()],
      };

      const msg1 = makeChatItem('evt_1', 1797000100, { bodyMarkdown: 'First message' }, { roomId: 'rm_reconnect' });
      const msg2 = makeChatItem(
        'evt_2',
        1797000120,
        {
          senderRole: 'agent',
          senderAgentId: 'dev_alice:dot-builder',
          bodyMarkdown: 'Dot reply after reconnect',
        },
        { roomId: 'rm_reconnect', senderSeq: 2 },
      );

      const staleSecondCall = Promise.withResolvers<CollabRoomDetailResponse>();
      const makeSnapshot = (timeline: CollabTimelineItem[], connected = true): CollabRoomDetailResponse => ({
        summary,
        members: [baseMember],
        topics: [],
        timeline,
        syncVector: { cursors: { dev_alice: timeline.length } },
        connection: {
          roomId: 'rm_reconnect',
          connected,
          relayUrl: 'wss://relay.example.com/v2/room',
          onlinePeers: [{ deviceId: 'dev_alice', online: connected }],
          lastError: connected ? null : 'relay disconnected',
        },
      });
      let nextGetRoomResponses: Array<() => Promise<CollabRoomDetailResponse>> = [
        async () => makeSnapshot([msg1], true),
      ];

      const bridgeStatus: DotBridgeStatus = {
        running: true,
        bindHost: '127.0.0.1',
        bindPort: 18793,
        configuredPort: 18793,
        autoStart: false,
        publicBaseUrl: null,
        localBaseUrl: 'http://127.0.0.1:18793',
        endpointsCount: 0,
        activeSubscriptionsCount: 0,
        expiringSoonCount: 0,
        expiredSubscriptionsCount: 0,
        lastError: null,
      };

      const api: CollabRoomApiClient = {
        listRooms: vi.fn(async () => [summary]),
        getRoom: vi.fn(async () => {
          const handler = nextGetRoomResponses.shift();
          if (!handler) {
            throw new Error('Unexpected unqueued getRoom() call');
          }
          return await handler();
        }),
        createRoom: vi.fn(async () => summary),
        createInvite: vi.fn(async () => ({ roomId: summary.roomId, inviteUri: 'flint-collab:v1:x', expiresAt: 1798000000 })),
        joinRoom: vi.fn(async () => summary),
        leaveRoom: vi.fn(async () => ({ ...summary, status: 'left' })),
        sendMessage: vi.fn(async () => msg1),
        mountAgent: vi.fn(async () => summary),
        updateAgentTier: vi.fn(async () => summary),
        connectRoom: vi.fn(async () => makeSnapshot([msg1, msg2], true).connection),
        removeMember: vi.fn(async () => summary),
        getDotBridgeStatus: vi.fn(async () => bridgeStatus),
        controlDotBridge: vi.fn(async () => bridgeStatus),
        listDotEndpoints: vi.fn(async () => []),
        upsertDotEndpoint: vi.fn(async () => {
          throw new Error('unused');
        }),
        deleteDotEndpoint: vi.fn(async ({ endpointSlug }) => ({ deleted: true, endpointSlug })),
        resetThreadHops: vi.fn(async ({ roomId, threadKey }) => ({
          roomId,
          threadKey: threadKey ?? 'main',
          hopCount: 0,
          lastHumanEventId: null,
          lastCountedEventId: null,
          tripped: false,
          updatedAt: 1797000200,
        })),
        getDotPromptTemplates: vi.fn(async () => []),
        onRoomUpdated: vi.fn(cb => {
          roomUpdatedListener = cb;
          return () => {
            roomUpdatedListener = null;
          };
        }),
        onMessage: vi.fn(cb => {
          messageListener = cb;
          return () => {
            messageListener = null;
          };
        }),
        onPresence: vi.fn(cb => {
          presenceListener = cb;
          return () => {
            presenceListener = null;
          };
        }),
        onConnection: vi.fn(cb => {
          connectionListener = cb;
          return () => {
            connectionListener = null;
          };
        }),
        onDotBridgeUpdated: vi.fn(() => () => {}),
        onDotProgress: vi.fn(cb => {
          dotProgressListener = cb;
          return () => {
            dotProgressListener = null;
          };
        }),
      };

      await act(async () => {
        root.render(createElement(CollabRoomWorkspace, { api }));
      });
      expect(api.getRoom).toHaveBeenCalledTimes(1);
      expect(container.querySelectorAll('[data-testid="collab-message-row"]').length).toBe(1);

      // Simulate disconnect followed by reconnect via live transport events.
      await act(async () => {
        connectionListener?.({
          roomId: 'rm_reconnect',
          connected: false,
          relayUrl: 'wss://relay.example.com/v2/room',
          onlinePeers: [],
          lastError: 'socket dropped',
        });
      });
      expect(container.textContent).toContain('collabRoom.connection.disconnected');

      await act(async () => {
        connectionListener?.({
          roomId: 'rm_reconnect',
          connected: true,
          relayUrl: 'wss://relay.example.com/v2/room',
          onlinePeers: [{ deviceId: 'dev_alice', online: true }],
          lastError: null,
        });
        presenceListener?.({
          roomId: 'rm_reconnect',
          onlinePeers: [
            { deviceId: 'dev_alice', online: true },
            { deviceId: 'dev_bob', online: true },
          ],
        });
      });
      expect(container.textContent).toContain('collabRoom.connection.connected');

      // Duplicate live message events deduplicate incrementally in memory without
      // triggering redundant full room refetches.
      await act(async () => {
        messageListener?.(msg2);
        messageListener?.(msg2);
      });
      expect(api.getRoom).toHaveBeenCalledTimes(1);
      expect(
        Array.from(container.querySelectorAll('[data-testid="collab-message-row"]')).map(r =>
          r.getAttribute('data-event-id'),
        ),
      ).toEqual(['evt_1', 'evt_2']);

      // Enqueue explicit responses for two room-updated full refreshes:
      // request #1 stalls with an older snapshot ([msg1]), while request #2 resolves first with [msg1, msg2].
      nextGetRoomResponses = [
        async () => await staleSecondCall.promise,
        async () => makeSnapshot([msg1, msg2], true),
      ];
      await act(async () => {
        roomUpdatedListener?.({ roomId: 'rm_reconnect' });
        roomUpdatedListener?.({ roomId: 'rm_reconnect' });
      });
      expect(api.getRoom).toHaveBeenCalledTimes(3);
      expect(nextGetRoomResponses).toHaveLength(0);
      expect(
        Array.from(container.querySelectorAll('[data-testid="collab-message-row"]')).map(r =>
          r.getAttribute('data-event-id'),
        ),
      ).toEqual(['evt_1', 'evt_2']);

      // Late arrival of stale request #1 (only [msg1]) must be ignored by per-room generation guard.
      await act(async () => {
        staleSecondCall.resolve(makeSnapshot([msg1], true));
        await Promise.resolve();
      });
      const rows = Array.from(container.querySelectorAll('[data-testid="collab-message-row"]'));
      expect(rows.map(r => r.getAttribute('data-event-id'))).toEqual(['evt_1', 'evt_2']);

      // Dot identity and role are separate localized badges, not raw metadata.
      const dotRow = rows[1];
      expect(dotRow?.textContent).not.toContain('\\u00b7');
      expect(dotRow?.querySelector('.collab-room__message-head')?.textContent).toContain('collabRoom.dot.externalBadge');
      expect(dotRow?.querySelector('.collab-room__dot-role-chip')?.textContent).toBe('collabRoom.dot.roles.builder');

      // Verify tripped Dot progress event surfaces circuit-breaker state for the active room
      // and refreshes room detail cleanly without duplicating timeline rows.
      nextGetRoomResponses = [async () => makeSnapshot([msg1, msg2], true)];
      await act(async () => {
        dotProgressListener?.({
          taskId: 'task_dot_breaker_01',
          roomId: 'rm_reconnect',
          threadKey: 'main',
          endpointSlug: 'dot-builder',
          status: 'tripped',
          summary: 'Hop limit reached (6/6)',
          eventId: 'evt_2',
          circuitTripped: true,
        });
      });
      expect(api.getRoom).toHaveBeenCalledTimes(4);
      expect(
        Array.from(container.querySelectorAll('[data-testid="collab-message-row"]')).map(r =>
          r.getAttribute('data-event-id'),
        ),
      ).toEqual(['evt_1', 'evt_2']);
      expect(container.querySelector('[data-testid="collab-hop-breaker-banner"]')).not.toBeNull();
      expect(container.textContent).toContain('collabRoom.dot.hops.trippedNotice');
    });
  });
});
