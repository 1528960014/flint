import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import type { WorkspaceInfo } from '@/shared/types';
import { useAssistantRunning } from '../../useRunningSessionProjection';

export function SidebarAssistantAvatar({ workspace, name }: { workspace: WorkspaceInfo; name: string }) {
  const running = useAssistantRunning(workspace);
  return <AssistantAvatar size={28} presetId={workspace.identity?.avatar} emoji={workspace.identity?.emoji}
    stableKey={workspace.assistantId || workspace.id} name={name}
    status={running ? 'running' : 'idle'} active={running} fps={8} />;
}
