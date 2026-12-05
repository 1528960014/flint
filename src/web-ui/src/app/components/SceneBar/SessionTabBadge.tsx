import { memo, type CSSProperties } from 'react';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import { WorkspaceIcon } from '@/app/components/WorkspaceIcon/WorkspaceIcon';
import { useSessionNavStatus } from '@/flow_chat/hooks/useSessionNavStatus';
import type { SessionNavStatusKind } from '@/flow_chat/utils/sessionNavStatus';
import { WorkspaceKind, type WorkspaceInfo } from '@/shared/types';
import { resolveAssistantName } from '@/shared/utils/assistantName';

export type SessionTabVisualStatus =
  | 'running'
  | 'attention'
  | 'unread'
  | 'queued'
  | 'error'
  | 'paused';

export interface SessionTabBadgeProps {
  sessionId: string;
  workspace: WorkspaceInfo;
  size?: number;
}

/**
 * Map all 10 runtime session navigation states into 6 calm, distinct visual
 * underglow tiers (idle renders unobstructed artwork with zero light noise).
 */
export function resolveSessionTabVisualStatus(
  kind: SessionNavStatusKind,
): SessionTabVisualStatus | null {
  switch (kind) {
    case 'running':
      return 'running';
    case 'approval':
    case 'input':
      return 'attention';
    case 'unread':
      return 'unread';
    case 'queued':
    case 'syncing':
      return 'queued';
    case 'error':
      return 'error';
    case 'paused':
    case 'stopped':
      return 'paused';
    case 'idle':
    default:
      return null;
  }
}

/**
 * Deterministic negative phase delay per sessionId so concurrent breathing
 * tabs pulse organically out of phase and never reset when reordered.
 */
export function computeUnderglowPhaseDelayMs(sessionId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < sessionId.length; i += 1) {
    hash ^= sessionId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const bucket = (hash >>> 0) % 22;
  return -(bucket * 100);
}

/**
 * Compact 16px assistant/workspace badge for cross-assistant SceneBar tabs.
 * Renders a 3-layer optical ambient underglow beneath the avatar (light-pipe
 * bar + specular core + upward wash) so the character artwork stays 100%
 * unobstructed while communicating live session states at a glance.
 * Subscribes only to its own session's status so streaming updates never
 * recompile the parent tab list.
 */
export const SessionTabBadge = memo(function SessionTabBadge({
  sessionId,
  workspace,
  size = 16,
}: SessionTabBadgeProps) {
  const status = useSessionNavStatus(sessionId);
  const isAssistant = workspace.workspaceKind === WorkspaceKind.Assistant;
  const visualStatus = resolveSessionTabVisualStatus(status.kind);
  const phaseStyle = {
    '--flint-underglow-delay': `${computeUnderglowPhaseDelayMs(sessionId)}ms`,
    '--flint-badge-size': `${size}px`,
  } as CSSProperties;

  return (
    <span
      className={`openbitfun-scene-bar__session-badge${visualStatus ? ` is-${visualStatus}` : ''}`}
      data-session-status={visualStatus ?? 'idle'}
      data-session-raw-status={status.kind}
      style={phaseStyle}
    >
      <span className="openbitfun-scene-bar__underglow-wash" aria-hidden="true" />
      <span className="openbitfun-scene-bar__badge-art">
        {isAssistant ? (
          <AssistantAvatar
            presetId={workspace.identity?.avatar}
            emoji={workspace.identity?.emoji}
            stableKey={workspace.assistantId ?? workspace.id}
            name={resolveAssistantName(workspace)}
            size={size}
            animate={false}
            decorative
          />
        ) : (
          <WorkspaceIcon workspace={workspace} size={size} />
        )}
      </span>
      <span className="openbitfun-scene-bar__underglow-bar" aria-hidden="true">
        <span className="openbitfun-scene-bar__underglow-core" />
      </span>
    </span>
  );
});

export default SessionTabBadge;
