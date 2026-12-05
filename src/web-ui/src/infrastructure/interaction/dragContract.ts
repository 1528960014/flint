/**
 * Typed Drag-and-Drop Contract, Proposal-before-Commit Drop State, Tree Parent
 * Protection, and Dual Pinned/Unpinned Containers (Arc Round 9).
 */

import { recordDiagnosticAction } from '@/infrastructure/diagnostics';

export const FLINT_DRAG_MIME = {
  session: 'application/x.flint.session',
  workspace: 'application/x.flint.workspace',
  file: 'application/x.flint.file',
  pane: 'application/x.flint.pane',
  spark: 'application/x.flint.spark',
} as const;

export type FlintDragKind = keyof typeof FLINT_DRAG_MIME;

export interface FlintDragPayload<K extends FlintDragKind = FlintDragKind> {
  kind: K;
  id: string;
  sourceContainerId?: string;
  isFromPinnedOrFavorite?: boolean;
  label?: string;
}

export interface DropTargetContext {
  targetKind: 'sidebar-dock' | 'space' | 'tab-list' | 'split-pane' | 'new-window';
  targetId: string;
  acceptedKinds: ReadonlyArray<FlintDragKind>;
  allowsReorder?: boolean;
}

export type DropProposalStatus = 'idle' | 'proposed' | 'invalidPayload' | 'rejected';

export interface ProposedDropState {
  status: DropProposalStatus;
  targetId: string | null;
  proposedDropIndex: number | null;
  payloadKind: FlintDragKind | null;
  transferMode: 'copy' | 'move';
}

export function writeTypedDragPayload(
  dataTransfer: Pick<DataTransfer, 'setData' | 'effectAllowed'>,
  payload: FlintDragPayload,
): void {
  const mime = FLINT_DRAG_MIME[payload.kind];
  dataTransfer.setData(mime, JSON.stringify(payload));
  dataTransfer.setData('text/plain', payload.label ?? payload.id);
  dataTransfer.effectAllowed = payload.isFromPinnedOrFavorite ? 'copyMove' : 'move';
}

/**
 * Inspects MIME types during `dragover` WITHOUT parsing JSON, so targets can
 * reject incompatible drops cheaply.
 */
export function detectDragKindFromTypes(types: ReadonlyArray<string>): FlintDragKind | null {
  const entries = Object.entries(FLINT_DRAG_MIME) as Array<[FlintDragKind, string]>;
  for (const [kind, mime] of entries) {
    if (types.includes(mime)) {
      return kind;
    }
  }
  return null;
}

export function readTypedDragPayload(
  dataTransfer: Pick<DataTransfer, 'getData' | 'types'>,
): { ok: true; payload: FlintDragPayload } | { ok: false; reason: 'invalidPayload' } {
  const kind = detectDragKindFromTypes(Array.from(dataTransfer.types ?? []));
  if (!kind) {
    return { ok: false, reason: 'invalidPayload' };
  }
  const raw = dataTransfer.getData(FLINT_DRAG_MIME[kind]);
  if (!raw) {
    return { ok: false, reason: 'invalidPayload' };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<FlintDragPayload>;
    if (parsed.kind !== kind || typeof parsed.id !== 'string' || !parsed.id) {
      return { ok: false, reason: 'invalidPayload' };
    }
    return { ok: true, payload: parsed as FlintDragPayload };
  } catch {
    return { ok: false, reason: 'invalidPayload' };
  }
}

/**
 * Target-declared drop acceptance (`acceptXxxDrop`).
 */
export function acceptDrop(
  payloadKind: FlintDragKind | null,
  target: DropTargetContext,
): boolean {
  if (!payloadKind) return false;
  if (target.allowsReorder === false) return false;
  return target.acceptedKinds.includes(payloadKind);
}

/**
 * Arc rule (`duplicateIfSourceItemIsPinnedOrTopApp`): dragging from pinned/favorites
 * copies by default instead of moving the pinned entry away.
 */
export function resolveDragTransferMode(input: {
  isSourcePinnedOrFavorite?: boolean;
  altKey?: boolean;
}): 'copy' | 'move' {
  if (input.isSourcePinnedOrFavorite || input.altKey) {
    return 'copy';
  }
  return 'move';
}

export class DropProposalController {
  private state: ProposedDropState = {
    status: 'idle',
    targetId: null,
    proposedDropIndex: null,
    payloadKind: null,
    transferMode: 'move',
  };

  getState(): Readonly<ProposedDropState> {
    return this.state;
  }

  propose(
    payloadKind: FlintDragKind | null,
    target: DropTargetContext,
    proposedIndex: number,
    transferMode: 'copy' | 'move' = 'move',
  ): Readonly<ProposedDropState> {
    if (!payloadKind) {
      this.state = {
        status: 'invalidPayload',
        targetId: target.targetId,
        proposedDropIndex: null,
        payloadKind: null,
        transferMode,
      };
      return this.state;
    }

    if (!acceptDrop(payloadKind, target)) {
      this.state = {
        status: 'rejected',
        targetId: target.targetId,
        proposedDropIndex: null,
        payloadKind,
        transferMode,
      };
      return this.state;
    }

    this.state = {
      status: 'proposed',
      targetId: target.targetId,
      proposedDropIndex: Math.max(0, Math.floor(proposedIndex)),
      payloadKind,
      transferMode,
    };
    return this.state;
  }

  commit(): ProposedDropState | null {
    const current = this.state;
    this.reset();
    if (current.status !== 'proposed') {
      return null;
    }
    recordDiagnosticAction('drag', 'drop_commit', `${current.payloadKind}@${current.targetId}#${current.proposedDropIndex}`);
    return current;
  }

  reset(): void {
    this.state = {
      status: 'idle',
      targetId: null,
      proposedDropIndex: null,
      payloadKind: null,
      transferMode: 'move',
    };
  }
}

// ---- Tree Parent Protection (`upsertAndProtectParents`) ----

export interface TreeNodeRecord {
  id: string;
  parentId: string | null;
}

/**
 * Moves `nodeId` under `newParentId` while protecting parent chains:
 * - Rejects cycles (moving an ancestor into its own descendant)
 * - Falls back to root (`null`) if `newParentId` does not exist, preventing orphan subtrees
 */
export function upsertAndProtectParents<T extends TreeNodeRecord>(
  nodes: ReadonlyArray<T>,
  nodeId: string,
  newParentId: string | null,
): { ok: true; nodes: T[] } | { ok: false; reason: 'cycle' | 'missingNode' } {
  const byId = new Map<string, T>(nodes.map((n) => [n.id, n]));
  const target = byId.get(nodeId);
  if (!target) {
    return { ok: false, reason: 'missingNode' };
  }

  const safeParentId = newParentId && byId.has(newParentId) ? newParentId : null;

  // Cycle check: walk upward from safeParentId to ensure we never hit nodeId.
  let cursor: string | null = safeParentId;
  const visited = new Set<string>();
  while (cursor !== null) {
    if (cursor === nodeId) {
      return { ok: false, reason: 'cycle' };
    }
    if (visited.has(cursor)) break;
    visited.add(cursor);
    cursor = byId.get(cursor)?.parentId ?? null;
  }

  const next = nodes.map((n) => (n.id === nodeId ? { ...n, parentId: safeParentId } : n));
  return { ok: true, nodes: next };
}

// ---- Dual Pinned / Unpinned Containers (Arc Round 9 Section 2) ----

export interface SpacePinnedPartition {
  spaceId: string;
  pinnedContainerId: string;
  unpinnedContainerId: string;
  pinnedIds: string[];
  unpinnedIds: string[];
  isPinnedCollapsed: boolean;
}

export function createSpacePinnedPartition(
  spaceId: string,
  pinnedIds: string[] = [],
  unpinnedIds: string[] = [],
): SpacePinnedPartition {
  const pinnedSet = new Set(pinnedIds);
  return {
    spaceId,
    pinnedContainerId: `pinned:${spaceId}`,
    unpinnedContainerId: `unpinned:${spaceId}`,
    pinnedIds: Array.from(pinnedSet),
    unpinnedIds: unpinnedIds.filter((id) => !pinnedSet.has(id)),
    isPinnedCollapsed: false,
  };
}

export function moveItemBetweenPinnedContainers(
  partition: SpacePinnedPartition,
  itemId: string,
  destination: 'pinned' | 'unpinned',
  insertIndex?: number,
): SpacePinnedPartition {
  const nextPinned = partition.pinnedIds.filter((id) => id !== itemId);
  const nextUnpinned = partition.unpinnedIds.filter((id) => id !== itemId);
  const targetList = destination === 'pinned' ? nextPinned : nextUnpinned;
  const clamped =
    insertIndex === undefined
      ? targetList.length
      : Math.max(0, Math.min(targetList.length, Math.floor(insertIndex)));
  targetList.splice(clamped, 0, itemId);

  return {
    ...partition,
    pinnedIds: nextPinned,
    unpinnedIds: nextUnpinned,
  };
}

export function toggleSpacePinnedCollapsed(
  partition: SpacePinnedPartition,
  collapsed?: boolean,
): SpacePinnedPartition {
  return {
    ...partition,
    isPinnedCollapsed: collapsed ?? !partition.isPinnedCollapsed,
  };
}
