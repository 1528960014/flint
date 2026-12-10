import type { WorkspaceKind } from '@/daemon-sdk/types/workspace';
import type { ContentRef } from '@/domains/contracts/layout';

export interface SparksSceneProps {
  sessionId: string | null;
  workspaceId?: string | null;
  workspacePath?: string | null;
  workspaceKind?: WorkspaceKind;
  onOpenPreview?: (contentRef: ContentRef) => void;
  className?: string;
}

export type SparkStatusFilter = 'all' | 'running' | 'idle' | 'pinned';

export type SparksTabId = 'sparks' | 'skills' | 'assistants-mcp';
