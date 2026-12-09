import type { ContentRef } from '@/domains/contracts/layout';

export type GitViewTab = 'changes' | 'branches' | 'worktrees';

export interface GitSceneProps {
  sessionId: string | null;
  workspaceId?: string | null;
  workspacePath?: string | null;
  onOpenPreview?: (contentRef: ContentRef) => void;
  className?: string;
}
