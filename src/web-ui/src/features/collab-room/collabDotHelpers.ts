/**
 * Pure helpers for Flint Collab Room native Dot Webhook bridge UI.
 *
 * Framework-free so every formatting, validation, mount-payload, and
 * circuit-breaker detection rule can be unit-tested directly without React.
 */

import type {
  CollabMountAgentParams,
  CollabTimelineItem,
  DotBridgeStatus,
  DotEndpointView,
  DotRolePreset,
  DotSubscriptionView,
  MountedAgentInfo,
} from './types';
import { asChatData, type CollabTranslate } from './collabRoomFormat';

export const DOT_ENGINE_TYPE = 'dot_webhook';
export const DOT_DEFAULT_MAX_HOPS = 6;
export const DOT_ROLE_PRESETS: readonly DotRolePreset[] = ['builder', 'reviewer', 'general'];

const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;

/** Returns true when a mounted agent routes through the native Dot Webhook bridge. */
export function isDotWebhookAgent(agent: Pick<MountedAgentInfo, 'engineType'>): boolean {
  return agent.engineType.trim().toLowerCase() === DOT_ENGINE_TYPE;
}

/** Normalize any role preset string into a canonical DotRolePreset. */
export function normalizeDotRolePreset(raw?: string | null): DotRolePreset {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (normalized === 'builder' || normalized === 'reviewer' || normalized === 'general') {
    return normalized;
  }
  return 'general';
}

/** Resolve the effective role preset of a mounted agent (falls back to roleTags / general). */
export function resolveMountedDotRole(agent: MountedAgentInfo): DotRolePreset {
  if (agent.rolePreset) {
    return normalizeDotRolePreset(agent.rolePreset);
  }
  for (const tag of agent.roleTags) {
    const low = tag.trim().toLowerCase();
    if (low === 'builder' || low === 'reviewer' || low === 'general') {
      return low;
    }
  }
  return 'general';
}

/** Validate a Dot endpoint slug against the backend's opaque slug contract. */
export function validateDotEndpointSlug(raw: string): boolean {
  return SLUG_PATTERN.test(raw.trim());
}

/** Compute a concise UI subscription health category from the backend subscription view. */
export type DotSubscriptionUiState = 'active' | 'expiring_soon' | 'disconnected';

export function resolveDotSubscriptionState(
  sub?: DotSubscriptionView | null,
): DotSubscriptionUiState {
  if (!sub) return 'disconnected';
  if (sub.liveness === 'active') return 'active';
  if (sub.liveness === 'expiring_soon') return 'expiring_soon';
  return 'disconnected';
}

/** Remaining minutes until `refreshBefore` (rounded up, clamped >= 1 when positive). */
export function computeRefreshMinutesLeft(
  sub?: DotSubscriptionView | null,
  nowSecs = Math.floor(Date.now() / 1000),
): number | null {
  if (!sub) return null;
  const remainingSecs =
    typeof sub.secondsUntilRefresh === 'number'
      ? sub.secondsUntilRefresh
      : typeof sub.refreshBefore === 'number'
        ? sub.refreshBefore - nowSecs
        : null;
  if (remainingSecs === null) return null;
  if (remainingSecs <= 0) return 0;
  return Math.max(1, Math.ceil(remainingSecs / 60));
}

/** Resolve the MCP path (`/dot/<slug>/mcp`) and best available endpoint URL. */
export function resolveDotMcpEndpoints(
  endpoint: DotEndpointView,
  bridge: DotBridgeStatus | null,
): { mcpPath: string; preferredUrl: string; localUrl: string; hasPublicUrl: boolean } {
  const mcpPath = `/dot/${endpoint.endpointSlug}/mcp`;
  const localUrl =
    endpoint.localMcpUrl ||
    `${(bridge?.localBaseUrl || 'http://127.0.0.1:18793').replace(/\/+$/, '')}${mcpPath}`;
  const publicUrl = endpoint.publicMcpUrl?.trim()
    ? endpoint.publicMcpUrl.trim()
    : bridge?.publicBaseUrl?.trim()
      ? `${bridge.publicBaseUrl.trim().replace(/\/+$/, '')}${mcpPath}`
      : '';
  return {
    mcpPath,
    preferredUrl: publicUrl || localUrl,
    localUrl,
    hasPublicUrl: Boolean(publicUrl),
  };
}

/** Build the one-click copyable MCP connector configuration block (local clipboard only). */
export function buildDotConnectorSnippet(
  endpoint: DotEndpointView,
  bridge: DotBridgeStatus | null,
  t: CollabTranslate,
): string {
  const { mcpPath, preferredUrl, localUrl, hasPublicUrl } = resolveDotMcpEndpoints(
    endpoint,
    bridge,
  );
  const lines = [
    t('collabRoom.dot.copy.connectorHeader', {
      name: endpoint.displayName,
      slug: endpoint.endpointSlug,
    }),
    t('collabRoom.dot.copy.connectorPath', { path: mcpPath }),
    t('collabRoom.dot.copy.connectorUrl', { url: preferredUrl }),
  ];
  if (!hasPublicUrl) {
    lines.push(t('collabRoom.dot.copy.connectorTunnelHint', { localUrl }));
  }
  lines.push(
    t('collabRoom.dot.copy.connectorAuthHeader', { token: endpoint.bearerToken }),
    t('collabRoom.dot.copy.connectorAuthQuery', {
      url: `${preferredUrl}?token=${endpoint.bearerToken}`,
    }),
    t('collabRoom.dot.copy.connectorSignature', { secret: endpoint.signingSecret }),
  );
  return lines.join('\n');
}

/** Resolve the static i18n label for a Dot role preset (keeps i18n static key proofs green). */
export function translateDotRolePreset(role: DotRolePreset | string | null | undefined, t: CollabTranslate): string {
  switch (normalizeDotRolePreset(role)) {
    case 'builder':
      return t('collabRoom.dot.roles.builder');
    case 'reviewer':
      return t('collabRoom.dot.roles.reviewer');
    case 'general':
      return t('collabRoom.dot.roles.general');
  }
}

/** Build the one-click copyable initial long-lived event binding prompt for ChatGPT Dot. */
export function buildDotInitialBindingPrompt(
  endpoint: DotEndpointView,
  t: CollabTranslate,
): string {
  const connectorName = `Flint Collab ${endpoint.displayName}`;
  return t('collabRoom.dot.copy.bindingPromptTemplate', {
    connectorName,
    slug: endpoint.endpointSlug,
    role: translateDotRolePreset(endpoint.rolePreset, t),
  });
}

/** Build safe `collab_mount_agent` parameters for a Dot endpoint (zero secrets/URLs). */
export function buildDotMountParams(
  roomId: string,
  endpoint: DotEndpointView,
  roleOverride?: DotRolePreset,
  accessTier: 'read_only' | 'observe' = 'read_only',
  offlineAccessTier: 'read_only' | 'observe' = 'observe',
): CollabMountAgentParams {
  const rolePreset = roleOverride ?? normalizeDotRolePreset(endpoint.rolePreset);
  return {
    roomId,
    assistantId: endpoint.endpointSlug,
    displayName: endpoint.displayName,
    engineType: DOT_ENGINE_TYPE,
    rolePreset,
    endpointSlug: endpoint.endpointSlug,
    roleTags: [rolePreset, 'dot'],
    accessTier,
    offlineAccessTier,
    allowProjectMemoryRead: false,
  };
}

/** Match a local mounted agent row to a configured Dot endpoint by slug or assistantId. */
export function findMountedDotAgent(
  localAgents: MountedAgentInfo[],
  endpointSlug: string,
): MountedAgentInfo | undefined {
  const target = endpointSlug.trim().toLowerCase();
  return localAgents.find(agent => {
    if (!isDotWebhookAgent(agent)) return false;
    const slug = (agent.endpointSlug ?? agent.assistantId).trim().toLowerCase();
    return slug === target;
  });
}

/** Returns true when a Dot agent is actively mounted in the room (not muted to L0 observe). */
export function isDotActivelyMounted(agent: MountedAgentInfo | undefined): boolean {
  return Boolean(agent && isDotWebhookAgent(agent) && agent.accessTier !== 'observe');
}

/** Normalized thread key matching backend `dot_thread_hops` (`main` for room-level timeline). */
export function normalizeDotThreadKey(threadId?: string | null): string {
  const trimmed = (threadId ?? '').trim();
  return trimmed.length > 0 ? trimmed : 'main';
}

/** Build a room+thread composite key for per-room partitioned circuit-breaker state (P1-R11). */
export function dotThreadPartitionKey(roomId: string, threadId?: string | null): string {
  return `${roomId}::${normalizeDotThreadKey(threadId)}`;
}

/** Detect whether the latest timeline message in the current thread indicates a tripped hop breaker. */
export function detectTrippedBreakerInTimeline(items: CollabTimelineItem[]): boolean {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.degraded) continue;
    const chat = asChatData(item.payload.data);
    if (chat.senderRole === 'human') {
      // Any subsequent human message automatically resets the backend hop counter.
      return false;
    }
    const body = chat.bodyMarkdown;
    if (
      body.includes('max_hops') ||
      body.includes('dot_thread_hops') ||
      body.includes('collab_reset_thread_hops') ||
      /circuit[- ]breaker/i.test(body) ||
      (body.includes('Dot') && body.includes('(') && /\/\d+\)/.test(body)) ||
      (body.includes('/') && body.includes('6') && chat.senderRole === 'agent' && body.includes('reset'))
    ) {
      return true;
    }
    // Check canonical backend trip notice signature (contains "(N/M)" hop ratio on an agent/system notice).
    if (
      (chat.senderRole === 'agent' || chat.senderRole === 'system') &&
      /\(\d+\/\d+\)|\uff08\d+\/\d+\uff09/.test(body) &&
      (body.includes('Dot') || body.includes('hop'))
    ) {
      return true;
    }
  }
  return false;
}

/** Filter mounted agents shown in the composer @-mention bar & autocomplete.
 * Muted (`observe`) Dot endpoints are treated as unmounted from mentions while local
 * standard assistants keep their existing Phase 1 behavior untouched. */
export function getMentionableAgents(agents: MountedAgentInfo[]): MountedAgentInfo[] {
  return agents.filter(agent => !isDotWebhookAgent(agent) || agent.accessTier !== 'observe');
}
