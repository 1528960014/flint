/**
 * CollabAgentBadges — roster badge row for a mounted agent.
 *
 * Shows the engine badge (Standard / ACP / Dot), the access-tier badge, the
 * self-owned-trusted badge, and the node capability tags advertised by the
 * Phase 2 mount contract.
 */

import React from 'react';
import { Bot, Cloud, ShieldCheck } from 'lucide-react';
import type { MountedAgentInfo, RoomAccessTier } from './types';
import { isDotWebhookAgent } from './collabDotHelpers';

export type CollabBadgeTranslate = (key: string, options?: Record<string, unknown>) => string;

export interface CollabAgentBadgesProps {
  agent: MountedAgentInfo;
  t: CollabBadgeTranslate;
  /** Render the compact variant (roster rows) vs full variant (inspector). */
  compact?: boolean;
  /** Omit the static tier badge when an inline tier selector is rendered alongside. */
  hideTier?: boolean;
}

function engineBadgeKind(agent: MountedAgentInfo): 'dot' | 'acp' | 'standard' {
  if (isDotWebhookAgent(agent)) return 'dot';
  if (agent.engineType === 'acp') return 'acp';
  return 'standard';
}

/** Semantic tone for a RoomAccessTier badge. */
function tierTone(tier: RoomAccessTier): string {
  switch (tier) {
    case 'observe':
      return 'is-observe';
    case 'read_only':
      return 'is-readonly';
    case 'sandbox_write':
      return 'is-sandbox';
    case 'privileged_with_approval':
      return 'is-privileged';
    default:
      return 'is-observe';
  }
}

export function translateAccessTier(tier: RoomAccessTier, t: CollabBadgeTranslate): string {
  switch (tier) {
    case 'observe':
      return t('collabRoom.tiers.observe');
    case 'read_only':
      return t('collabRoom.tiers.readOnly');
    case 'sandbox_write':
      return t('collabRoom.badges.tierSandbox');
    case 'privileged_with_approval':
      return t('collabRoom.badges.tierPrivileged');
    default:
      return tier;
  }
}

export const CollabAgentBadges: React.FC<CollabAgentBadgesProps> = ({
  agent,
  t,
  compact = false,
  hideTier = false,
}) => {
  const engine = engineBadgeKind(agent);
  const capabilities = agent.capabilities ?? [];
  const maxCaps = compact ? 3 : 6;
  const visibleCaps = capabilities.slice(0, maxCaps);
  const extraCaps = capabilities.length - visibleCaps.length;

  return (
    <span className="collab-room__agent-badges" data-testid={`collab-agent-badges-${agent.roomAgentId}`}>
      <span className={`collab-room__engine-badge is-${engine}`} title={t(`collabRoom.badges.engine.${engine}`)}>
        {engine === 'dot' ? <Cloud size={10} aria-hidden="true" /> : <Bot size={10} aria-hidden="true" />}
        <span>{t(`collabRoom.badges.engine.${engine}`)}</span>
      </span>
      {!hideTier && (
        <span
          className={`collab-room__tier-badge ${tierTone(agent.accessTier)}`}
          title={t('collabRoom.badges.tierTitle')}
        >
          {translateAccessTier(agent.accessTier, t)}
        </span>
      )}
      {agent.selfOwnedTrusted && (
        <span
          className="collab-room__trust-badge"
          title={t('collabRoom.badges.trustedHint')}
          data-testid={`collab-agent-trusted-${agent.roomAgentId}`}
        >
          <ShieldCheck size={10} aria-hidden="true" />
          <span>{t('collabRoom.badges.trusted')}</span>
        </span>
      )}
      {visibleCaps.map(cap => (
        <span key={cap} className="collab-room__capability-tag" title={cap}>
          {cap}
        </span>
      ))}
      {extraCaps > 0 && (
        <span className="collab-room__capability-tag collab-room__capability-tag--more">
          {t('collabRoom.badges.moreCapabilities', { count: extraCaps })}
        </span>
      )}
    </span>
  );
};

export default CollabAgentBadges;
