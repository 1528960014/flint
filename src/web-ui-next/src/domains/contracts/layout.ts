export type PaneId = 'primary' | 'secondary' | (string & {});

export type ResourceId = string;

export type PaneMode = 'chat-only' | 'split' | 'content-only';

/**
 * Immutable logical pointer bound to a physical workbench pane.
 * Strictly decoupled from both `PaneId` (layout geometry) and `ResourceId` (L4 entity handle).
 */
export type ContentRef =
  | { kind: 'session'; sessionId: string }
  | { kind: 'file-preview'; workspaceId: string; path: string; line?: number }
  | { kind: 'diff-preview'; workspaceId: string; path: string; staged?: boolean; diffText?: string }
  | { kind: 'file'; workspaceId: string; path: string; line?: number }
  | { kind: 'diff'; workspaceId: string; path: string; staged?: boolean }
  | { kind: 'visual'; ownerId: string; workspaceId: string; sessionId: string; turnId: string; itemId: string; uri?: string; receiptId?: string; title?: string }
  | { kind: 'terminal'; terminalId: string }
  | { kind: 'git'; workspaceId: string }
  | { kind: 'super-agent' }
  | { kind: 'spark'; sparkId: string };

export interface PaneSlot {
  paneId: PaneId;
  contentRef: ContentRef | null;
  resourceId: ResourceId | null;
  pinned?: boolean;
}

/**
 * Wave 1 uses `single` and `split-2`; `easel-grid` is reserved for Wave 2 Arc Easel
 * evolution without rewriting L2 catalog or L4 entity stores.
 */
export type LayoutNode =
  | { type: 'single'; paneId: PaneId }
  | {
      type: 'split-2';
      direction: 'horizontal' | 'vertical';
      ratio: number;
      first: PaneId;
      second: PaneId;
    }
  | {
      type: 'easel-grid';
      columns: number;
      paneIds: PaneId[];
    };

export interface WorkbenchLayoutSnapshot {
  panesById: Record<PaneId, PaneSlot>;
  activePaneId: PaneId;
  layoutTree: LayoutNode;
  secondaryVisible: boolean;
  secondaryWidth: number;
  paneModeBySession: Record<string, PaneMode>;
}

export interface WorkbenchLayoutActions {
  bindPane(paneId: PaneId, contentRef: ContentRef | null, resourceId?: ResourceId | null): void;
  setActivePane(paneId: PaneId): void;
  openInSecondaryPane(contentRef: ContentRef, resourceId?: ResourceId | null): void;
  closeSecondaryPane(): void;
  setSecondaryWidth(width: number): void;
  setSessionPaneMode(sessionKey: string, mode: PaneMode): void;
}
