import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildDotConnectorSnippet,
  buildDotInitialBindingPrompt,
  buildDotMountParams,
  computeRefreshMinutesLeft,
  detectTrippedBreakerInTimeline,
  dotThreadPartitionKey,
  findMountedDotAgent,
  getMentionableAgents,
  isDotActivelyMounted,
  isDotWebhookAgent,
  normalizeDotRolePreset,
  resolveDotSubscriptionState,
  validateDotEndpointSlug,
} from './collabDotHelpers';
import type {
  CollabTimelineItem,
  DotBridgeStatus,
  DotEndpointView,
  MountedAgentInfo,
} from './types';

function makeEndpoint(overrides?: Partial<DotEndpointView>): DotEndpointView {
  return {
    endpointSlug: 'dot1',
    displayName: 'Dot-1',
    rolePreset: 'builder',
    workspaceHint: 'flint (worktree: dot-builder)',
    branchHint: 'collab/dot-builder',
    maxHops: 6,
    bearerToken: 'secret-bearer-token-123',
    signingSecret: 'secret-hmac-456',
    enabled: true,
    updatedAt: 1797000000,
    localMcpUrl: 'http://127.0.0.1:18793/dot/dot1/mcp',
    publicMcpUrl: 'https://dot.example.com/dot/dot1/mcp',
    subscription: null,
    ...overrides,
  };
}

function makeMountedAgent(overrides?: Partial<MountedAgentInfo>): MountedAgentInfo {
  return {
    roomAgentId: 'dev_alic:dot1',
    principalId: 'dev_alice',
    assistantId: 'dot1',
    displayName: 'Dot-1',
    engineType: 'dot_webhook',
    roleTags: ['builder', 'dot'],
    accessTier: 'read_only',
    offlineAccessTier: 'observe',
    status: 'idle',
    priority: 100,
    allowProjectMemoryRead: false,
    rolePreset: 'builder',
    endpointSlug: 'dot1',
    ...overrides,
  };
}

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
}

function extractPlaceholders(value: string): string[] {
  const matches = value.match(/\{\{\s*\w+\s*\}\}/g) ?? [];
  return [...new Set(matches.map(m => m.replace(/\s+/g, '')))].sort();
}

describe('collabDotHelpers', () => {
  it('validates endpoint slugs strictly against backend rules', () => {
    expect(validateDotEndpointSlug('dot1')).toBe(true);
    expect(validateDotEndpointSlug('Dot_Reviewer-2')).toBe(true);
    expect(validateDotEndpointSlug('')).toBe(false);
    expect(validateDotEndpointSlug('-bad')).toBe(false);
    expect(validateDotEndpointSlug('https://evil.com/dot1')).toBe(false);
    expect(validateDotEndpointSlug('dot1/mcp')).toBe(false);
    expect(validateDotEndpointSlug('a'.repeat(49))).toBe(false);
  });

  it('maps subscription liveness to active / expiring_soon / disconnected states', () => {
    expect(resolveDotSubscriptionState(null)).toBe('disconnected');
    expect(
      resolveDotSubscriptionState({
        endpointSlug: 'dot1',
        eventType: 'collab_room.mentioned',
        callbackUrl: 'https://cb.example.com',
        subscriptionId: 'sub_1',
        refreshBefore: 1797003600,
        status: 'active',
        liveness: 'active',
        secondsUntilRefresh: 3600,
        updatedAt: 1797000000,
      }),
    ).toBe('active');

    const expiring = {
      endpointSlug: 'dot1',
      eventType: 'collab_room.mentioned',
      callbackUrl: 'https://cb.example.com',
      subscriptionId: 'sub_1',
      refreshBefore: 1797000300,
      status: 'active',
      liveness: 'expiring_soon' as const,
      secondsUntilRefresh: 290,
      updatedAt: 1797000000,
    };
    expect(resolveDotSubscriptionState(expiring)).toBe('expiring_soon');
    expect(computeRefreshMinutesLeft(expiring)).toBe(5);
    expect(
      computeRefreshMinutesLeft({ ...expiring, secondsUntilRefresh: null }, 1797000000),
    ).toBe(5);
    expect(
      resolveDotSubscriptionState({
        ...expiring,
        liveness: 'expired',
      }),
    ).toBe('disconnected');
  });

  it('builds safe mount params with zero secrets or callback URLs', () => {
    const endpoint = makeEndpoint();
    const params = buildDotMountParams('rm_001', endpoint, 'reviewer');
    expect(params).toEqual({
      roomId: 'rm_001',
      assistantId: 'dot1',
      displayName: 'Dot-1',
      engineType: 'dot_webhook',
      rolePreset: 'reviewer',
      endpointSlug: 'dot1',
      roleTags: ['reviewer', 'dot'],
      accessTier: 'read_only',
      offlineAccessTier: 'observe',
      allowProjectMemoryRead: false,
    });
    const serialized = JSON.stringify(params);
    expect(serialized).not.toContain(endpoint.bearerToken);
    expect(serialized).not.toContain(endpoint.signingSecret);
    expect(serialized).not.toContain('https://');
  });

  it('builds local clipboard connector & binding snippets via i18n translator', () => {
    const endpoint = makeEndpoint();
    const bridge: DotBridgeStatus = {
      running: true,
      bindHost: '127.0.0.1',
      bindPort: 18793,
      configuredPort: 18793,
      autoStart: true,
      publicBaseUrl: 'https://dot.example.com',
      localBaseUrl: 'http://127.0.0.1:18793',
      endpointsCount: 1,
      activeSubscriptionsCount: 1,
      expiringSoonCount: 0,
      expiredSubscriptionsCount: 0,
      lastError: null,
    };
    const t = (key: string, opts?: Record<string, unknown>) =>
      `${key}:${JSON.stringify(opts ?? {})}`;

    const snippet = buildDotConnectorSnippet(endpoint, bridge, t);
    expect(snippet).toContain('/dot/dot1/mcp');
    expect(snippet).toContain('https://dot.example.com/dot/dot1/mcp');
    expect(snippet).toContain('secret-bearer-token-123');
    expect(snippet).toContain('secret-hmac-456');

    const binding = buildDotInitialBindingPrompt(endpoint, t);
    expect(binding).toContain('Flint Collab Dot-1');
    expect(binding).toContain('dot1');
    expect(binding).toContain('collabRoom.dot.roles.builder');
  });

  it('filters muted Dot agents from @ mentions while preserving standard assistants', () => {
    const localBot = makeMountedAgent({
      roomAgentId: 'dev_alic:arch-1',
      assistantId: 'arch-1',
      displayName: 'ArchBot',
      engineType: 'standard',
      accessTier: 'observe',
      endpointSlug: null,
    });
    const activeDot = makeMountedAgent({
      roomAgentId: 'dev_alic:dot1',
      assistantId: 'dot1',
      displayName: 'Dot-1',
      accessTier: 'read_only',
    });
    const unmountedDot = makeMountedAgent({
      roomAgentId: 'dev_alic:dot2',
      assistantId: 'dot2',
      displayName: 'Dot-2',
      accessTier: 'observe',
      endpointSlug: 'dot2',
    });

    expect(isDotWebhookAgent(localBot)).toBe(false);
    expect(isDotActivelyMounted(activeDot)).toBe(true);
    expect(isDotActivelyMounted(unmountedDot)).toBe(false);
    expect(findMountedDotAgent([localBot, activeDot, unmountedDot], 'dot2')?.roomAgentId).toBe(
      'dev_alic:dot2',
    );
    expect(getMentionableAgents([localBot, activeDot, unmountedDot]).map(a => a.roomAgentId)).toEqual([
      'dev_alic:arch-1',
      'dev_alic:dot1',
    ]);
  });

  it('detects tripped breaker notices in timeline and clears when human speaks afterward', () => {
    const makeItem = (
      eventId: string,
      senderRole: 'human' | 'agent',
      bodyMarkdown: string,
    ): CollabTimelineItem => ({
      eventId,
      roomId: 'rm_1',
      epoch: 1,
      senderDeviceId: 'dev_alice',
      senderSeq: 1,
      hlc: '1797000000001:0000:alice',
      kind: 'chat.message',
      schemaVersion: 1,
      degraded: false,
      receivedAt: 1797000100,
      payload: {
        schemaVersion: 1,
        kind: 'chat.message',
        data: { bodyMarkdown, senderRole, mentions: [] },
      },
    });

    const trippedNotice = makeItem(
      'evt_1',
      'agent',
      'Paused cloud Dot handoff at limit (6/6). Please reset hops or post a human message.',
    );
    expect(detectTrippedBreakerInTimeline([trippedNotice])).toBe(true);

    const humanReply = makeItem('evt_2', 'human', 'Continue to next step');
    expect(detectTrippedBreakerInTimeline([trippedNotice, humanReply])).toBe(false);
    expect(normalizeDotRolePreset('REVIEWER')).toBe('reviewer');
    expect(normalizeDotRolePreset('unknown')).toBe('general');
    expect(dotThreadPartitionKey('rm_1', null)).toBe('rm_1::main');
    expect(dotThreadPartitionKey('rm_1', 'design')).toBe('rm_1::design');
  });

  it('keeps zh-CN, zh-TW, and en-US collabRoom.dot locale keys and placeholders in exact parity', () => {
    const locales = ['zh-CN', 'zh-TW', 'en-US'] as const;
    const dotTables = Object.fromEntries(
      locales.map(locale => {
        const jsonPath = resolve(process.cwd(), 'src', 'locales', locale, 'common.json');
        const parsed = JSON.parse(readFileSync(jsonPath, 'utf8')) as {
          collabRoom?: { dot?: Record<string, unknown> };
        };
        return [locale, parsed.collabRoom?.dot ?? {}];
      }),
    ) as Record<(typeof locales)[number], Record<string, unknown>>;

    const cnKeys = flattenKeys(dotTables['zh-CN']);
    const twKeys = flattenKeys(dotTables['zh-TW']);
    const enKeys = flattenKeys(dotTables['en-US']);

    expect(cnKeys.length).toBeGreaterThan(40);
    expect(twKeys).toEqual(cnKeys);
    expect(enKeys).toEqual(cnKeys);

    const readPath = (root: Record<string, unknown>, dotted: string): string => {
      let cur: unknown = root;
      for (const seg of dotted.split('.')) {
        cur = (cur as Record<string, unknown>)[seg];
      }
      return String(cur ?? '');
    };

    for (const key of cnKeys) {
      const cnVal = readPath(dotTables['zh-CN'], key);
      const twVal = readPath(dotTables['zh-TW'], key);
      const enVal = readPath(dotTables['en-US'], key);
      expect(cnVal.trim().length, `zh-CN collabRoom.dot.${key} should not be empty`).toBeGreaterThan(0);
      expect(twVal.trim().length, `zh-TW collabRoom.dot.${key} should not be empty`).toBeGreaterThan(0);
      expect(enVal.trim().length, `en-US collabRoom.dot.${key} should not be empty`).toBeGreaterThan(0);
      expect(extractPlaceholders(twVal), `zh-TW placeholders mismatch for ${key}`).toEqual(
        extractPlaceholders(cnVal),
      );
      expect(extractPlaceholders(enVal), `en-US placeholders mismatch for ${key}`).toEqual(
        extractPlaceholders(cnVal),
      );
    }
  });
});
