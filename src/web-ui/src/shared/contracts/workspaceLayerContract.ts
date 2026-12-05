/**
 * Three-tier ID separation, Slot-vs-Content `ContentRef`, isolated Peek references,
 * directional split verbs, named split failure reasons, and serializable layout
 * blueprints (Arc Rounds 5 & 11).
 *
 * Enforces compile-time separation across:
 * 1. Window tier:     WindowId, ContentPaneId, PeekContentPaneId (lives with window)
 * 2. Catalog tier:    SpaceId, SidebarItemId, FolderId, PinnedContainerId, UnpinnedContainerId (persisted)
 * 3. Runtime tier:    ContentRuntimeId, SessionRuntimeId, TabRuntimeId (lives with process)
 *
 * Catalog (L2) and Runtime (L4) never reference each other directly; Workspace (L3)
 * translates via `ContentRef` (splitting slot `paneId` from `contentId`) so reparenting
 * is a pure mapping rewrite without cloning runtime state.
 */

declare const brandSymbol: unique symbol;
type Branded<T, B extends string> = T & { readonly [brandSymbol]: B };

// ---- Tier 1: Window / Slot IDs ----
export type WindowId = Branded<string, 'WindowId'>;
export type ContentPaneId = Branded<string, 'ContentPaneId'>;
export type PeekContentPaneId = Branded<string, 'PeekContentPaneId'>;

// ---- Tier 2: Persisted Catalog IDs ----
export type SpaceId = Branded<string, 'SpaceId'>;
export type SidebarItemId = Branded<string, 'SidebarItemId'>;
export type FolderId = Branded<string, 'FolderId'>;
export type PinnedContainerId = Branded<string, 'PinnedContainerId'>;
export type UnpinnedContainerId = Branded<string, 'UnpinnedContainerId'>;

// ---- Tier 3: Process-scoped Runtime IDs ----
export type ContentRuntimeId = Branded<string, 'ContentRuntimeId'>;
export type SessionRuntimeId = Branded<string, 'SessionRuntimeId'>;
export type TabRuntimeId = Branded<string, 'TabRuntimeId'>;

export const asWindowId = (id: string): WindowId => id as WindowId;
export const asContentPaneId = (id: string): ContentPaneId => id as ContentPaneId;
export const asPeekContentPaneId = (id: string): PeekContentPaneId => id as PeekContentPaneId;
export const asSpaceId = (id: string): SpaceId => id as SpaceId;
export const asSidebarItemId = (id: string): SidebarItemId => id as SidebarItemId;
export const asFolderId = (id: string): FolderId => id as FolderId;
export const asPinnedContainerId = (id: string): PinnedContainerId => id as PinnedContainerId;
export const asUnpinnedContainerId = (id: string): UnpinnedContainerId => id as UnpinnedContainerId;
export const asContentRuntimeId = (id: string): ContentRuntimeId => id as ContentRuntimeId;
export const asSessionRuntimeId = (id: string): SessionRuntimeId => id as SessionRuntimeId;
export const asTabRuntimeId = (id: string): TabRuntimeId => id as TabRuntimeId;

export type WorkspaceContentKind = 'session' | 'editor' | 'diff' | 'spark' | 'browser' | 'terminal';

/**
 * L3 workspace reference separating slot identity (`paneId`) from content runtime
 * identity (`contentId`) and optional persisted catalog origin (`catalogItemId`).
 */
export interface ContentRef {
  paneId: ContentPaneId;
  contentId: ContentRuntimeId;
  kind: WorkspaceContentKind;
  catalogItemId?: SidebarItemId;
}

/**
 * Isolated hover/peek state so transient previews never pollute primary selection.
 */
export interface IsolatedPeekState {
  peekedItemId: SidebarItemId | null;
  peekContentPaneId: PeekContentPaneId | null;
  focusedPeekContentId: ContentRuntimeId | null;
}

export function createEmptyPeekState(): IsolatedPeekState {
  return {
    peekedItemId: null,
    peekContentPaneId: null,
    focusedPeekContentId: null,
  };
}

/**
 * Reparents content from `sourcePaneId` into `destinationPaneId` by rewriting
 * only the slot->content mapping; the underlying L4 runtime is untouched.
 */
export function reparentContentRef(
  paneMap: Readonly<Record<string, ContentRef>>,
  sourcePaneId: ContentPaneId,
  destinationPaneId: ContentPaneId,
): Record<string, ContentRef> | null {
  const source = paneMap[sourcePaneId];
  if (!source) return null;
  if (sourcePaneId === destinationPaneId) {
    return { ...paneMap };
  }
  const next: Record<string, ContentRef> = { ...paneMap };
  delete next[sourcePaneId];
  next[destinationPaneId] = {
    ...source,
    paneId: destinationPaneId,
  };
  return next;
}

// ---- Directional Split Verbs, Named Failure Enum & Serializable Blueprints ----

export type SplitDirection = 'left' | 'right' | 'top' | 'bottom';
export type SplitAxis = 'row' | 'col';

export type SplitFailureReason =
  | 'maxPanesExceeded'
  | 'paneTooNarrow'
  | 'invalidTarget'
  | 'containerMissing'
  | 'duplicateInView'
  | 'operationNotAllowed';

export type SplitOperationResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: SplitFailureReason; message: string };

export type LayoutBlueprintNode =
  | {
      type: 'leaf';
      paneId: ContentPaneId;
      minWidthPx?: number;
      minHeightPx?: number;
    }
  | {
      type: 'split';
      splitId: string;
      axis: SplitAxis;
      ratio: number;
      first: LayoutBlueprintNode;
      second: LayoutBlueprintNode;
    };

export interface WorkspaceLayoutBlueprint {
  schemaVersion: 1;
  windowId: WindowId;
  spaceId: SpaceId;
  generation: number;
  root: LayoutBlueprintNode;
  focusedPaneId: ContentPaneId;
  paneRefs: Record<string, ContentRef>;
}

export interface SplitConstraints {
  maxPanes?: number;
  minPaneWidthPx?: number;
  minPaneHeightPx?: number;
  containerWidthPx?: number;
  containerHeightPx?: number;
  /** Mirror left<->right (e.g. RTL or inverted layout orientation). */
  mirrored?: boolean;
}

const DEFAULT_MAX_PANES = 6;
const DEFAULT_MIN_PANE_WIDTH_PX = 260;
const DEFAULT_MIN_PANE_HEIGHT_PX = 180;
const MIN_RATIO = 0.15;
const MAX_RATIO = 0.85;

export function collectBlueprintPaneIds(node: LayoutBlueprintNode): ContentPaneId[] {
  if (node.type === 'leaf') return [node.paneId];
  return [...collectBlueprintPaneIds(node.first), ...collectBlueprintPaneIds(node.second)];
}

export function resolveEffectiveDirection(
  direction: SplitDirection,
  mirrored = false,
): SplitDirection {
  if (!mirrored) return direction;
  if (direction === 'left') return 'right';
  if (direction === 'right') return 'left';
  return direction;
}

/**
 * Unified 4-direction split verb (`addPaneInDirection`) returning a named
 * `SplitOperationResult` instead of silently returning `false`.
 */
export function addPaneInDirection(
  root: LayoutBlueprintNode | null,
  targetPaneId: ContentPaneId,
  newPaneId: ContentPaneId,
  direction: SplitDirection,
  constraints: SplitConstraints = {},
  splitId = `split_${Date.now().toString(36)}`,
): SplitOperationResult<LayoutBlueprintNode> {
  if (!root) {
    return {
      ok: false,
      reason: 'containerMissing',
      message: 'No split view container exists to insert a pane.',
    };
  }

  const existingPanes = collectBlueprintPaneIds(root);
  const maxPanes = constraints.maxPanes ?? DEFAULT_MAX_PANES;
  if (existingPanes.length >= maxPanes) {
    return {
      ok: false,
      reason: 'maxPanesExceeded',
      message: `Cannot exceed maximum of ${maxPanes} split panes.`,
    };
  }

  if (existingPanes.includes(newPaneId)) {
    return {
      ok: false,
      reason: 'duplicateInView',
      message: `Pane ${newPaneId} already exists in this split container.`,
    };
  }

  if (!existingPanes.includes(targetPaneId)) {
    return {
      ok: false,
      reason: 'invalidTarget',
      message: `Target pane ${targetPaneId} was not found in the layout tree.`,
    };
  }

  const effectiveDir = resolveEffectiveDirection(direction, constraints.mirrored);
  const axis: SplitAxis = effectiveDir === 'left' || effectiveDir === 'right' ? 'row' : 'col';
  const minW = constraints.minPaneWidthPx ?? DEFAULT_MIN_PANE_WIDTH_PX;
  const minH = constraints.minPaneHeightPx ?? DEFAULT_MIN_PANE_HEIGHT_PX;

  if (
    axis === 'row' &&
    constraints.containerWidthPx !== undefined &&
    constraints.containerWidthPx / (existingPanes.length + 1) < minW
  ) {
    return {
      ok: false,
      reason: 'paneTooNarrow',
      message: `Container width ${constraints.containerWidthPx}px is too narrow for another pane (min ${minW}px).`,
    };
  }

  if (
    axis === 'col' &&
    constraints.containerHeightPx !== undefined &&
    constraints.containerHeightPx / (existingPanes.length + 1) < minH
  ) {
    return {
      ok: false,
      reason: 'paneTooNarrow',
      message: `Container height ${constraints.containerHeightPx}px is too short for another pane (min ${minH}px).`,
    };
  }

  const insertBefore = effectiveDir === 'left' || effectiveDir === 'top';
  const newLeaf: LayoutBlueprintNode = {
    type: 'leaf',
    paneId: newPaneId,
    minWidthPx: minW,
    minHeightPx: minH,
  };

  const replace = (node: LayoutBlueprintNode): LayoutBlueprintNode => {
    if (node.type === 'leaf') {
      if (node.paneId !== targetPaneId) return node;
      return {
        type: 'split',
        splitId,
        axis,
        ratio: 0.5,
        first: insertBefore ? newLeaf : node,
        second: insertBefore ? node : newLeaf,
      };
    }
    return {
      ...node,
      first: replace(node.first),
      second: replace(node.second),
    };
  };

  return { ok: true, value: replace(root) };
}

/**
 * Validates a persisted `WorkspaceLayoutBlueprint` before restoration.
 */
export function validateLayoutBlueprint(
  blueprint: WorkspaceLayoutBlueprint,
): SplitOperationResult<WorkspaceLayoutBlueprint> {
  if (blueprint.schemaVersion !== 1 || !blueprint.root) {
    return {
      ok: false,
      reason: 'containerMissing',
      message: 'Blueprint is missing a valid schema version or root node.',
    };
  }

  const seen = new Set<string>();
  const validateNode = (node: LayoutBlueprintNode): SplitOperationResult<true> => {
    if (node.type === 'leaf') {
      if (seen.has(node.paneId)) {
        return {
          ok: false,
          reason: 'duplicateInView',
          message: `Duplicate paneId ${node.paneId} in blueprint.`,
        };
      }
      seen.add(node.paneId);
      return { ok: true, value: true };
    }

    if (!Number.isFinite(node.ratio) || node.ratio < MIN_RATIO || node.ratio > MAX_RATIO) {
      return {
        ok: false,
        reason: 'operationNotAllowed',
        message: `Split ratio ${node.ratio} is outside [${MIN_RATIO}, ${MAX_RATIO}].`,
      };
    }

    const left = validateNode(node.first);
    if (!left.ok) return left;
    return validateNode(node.second);
  };

  const treeCheck = validateNode(blueprint.root);
  if (!treeCheck.ok) return treeCheck;

  if (!seen.has(blueprint.focusedPaneId)) {
    return {
      ok: false,
      reason: 'invalidTarget',
      message: `Focused pane ${blueprint.focusedPaneId} does not exist in blueprint.`,
    };
  }

  return { ok: true, value: blueprint };
}
