import { memo } from 'react';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import { WorkspaceIcon } from '@/app/components/WorkspaceIcon/WorkspaceIcon';
import { useSessionNavStatus } from '@/flow_chat/hooks/useSessionNavStatus';
import { WorkspaceKind, type WorkspaceInfo } from '@/shared/types';
import { resolveAssistantName } from '@/shared/utils/assistantName';

export interface SessionTabBadgeProps {
  sessionId: string;
  workspace: WorkspaceInfo;
  size?: number;
}

/**
 * Compact 16px assistant/workspace badge for cross-assistant SceneBar tabs.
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
  const dotTone =
    status.kind === 'running' || status.kind === 'queued'
      ? 'running'
      : status.kind === 'approval' || status.kind === 'input'
        ? 'attention'
        : status.kind === 'error'
          ? 'error'
          : null;

  return (
    <span
      className="openbitfun-scene-bar__session-badge"
      data-session-status={dotTone ?? undefined}
    >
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
      {dotTone && (
        <span
          className={`openbitfun-scene-bar__session-dot is-${dotTone}`}
          aria-hidden="true"
        />
      )}
    </span>
  );
});

export default SessionTabBadge;
