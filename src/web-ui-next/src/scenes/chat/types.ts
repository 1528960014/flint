import type { ContentRef } from '@/domains/contracts/layout';

export type ReadonlyPreviewContentRef = Extract<
  ContentRef,
  { kind: 'file-preview' | 'diff-preview' }
>;

/**
 * Frozen Track C scene entry contract for Phase 2B App/Shell wiring.
 * Avoids direct imports of Track B stores while staying 100% type-safe.
 */
export interface ChatSceneProps {
  sessionId: string | null;
  workspaceId?: string | null;
  workspaceKind?: import('@/daemon-sdk/types/workspace').WorkspaceKind;
  workspacePath?: string | null;
  onOpenPreview?: (contentRef: ContentRef) => void;
  onSessionCreated?: (sessionId: string) => void;
  className?: string;
}

export interface ReadonlyFileDiffPaneProps {
  contentRef: ReadonlyPreviewContentRef;
  workspacePath?: string | null;
  onClose?: () => void;
  className?: string;
}
