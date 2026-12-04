/**
 * workbenchSnapStore — manages tiled multi-pane Snap Layouts (2 to 4 cells)
 * alongside Flint's keyed scene/canvas surfaces.
 *
 * When inactive (default), WorkbenchLayout uses the classic SplitView path.
 * Entering any Snap template activates the tiled deck without remounting
 * mounted scenes or the contextual AuxPane canvas.
 */

import { create } from 'zustand';
import type { SceneTabId } from '../../components/SceneBar/types';
import { isGlobalOverlaySceneId } from '../../scenes/registry';
import {
  createSnapTree,
  projectSnapLayout,
  snapCellCount,
  type ProjectSnapOptions,
  type SnapMultiTemplate,
  type SnapNode,
  type SnapTemplate,
} from './snapTree';

export type SnapMemberId = SceneTabId | 'canvas';

/**
 * Computes initial Snap members when transitioning from single/classic mode
 * into a multi-pane Snap template. Prioritizes the target and already-open
 * workspace tabs (including parallel chat sessions) ahead of the contextual
 * Canvas so an unopened default Canvas never displaces open tabs.
 */
export function buildSnapSeedMembers(params: {
  primaryTarget: SnapMemberId;
  primarySel: SceneTabId | null;
  secondarySel: SceneTabId | null;
  secondaryIsOpenCanvas: boolean;
  openTabs: readonly { id: SceneTabId; lastUsed: number }[];
}): Record<number, SnapMemberId> {
  const seeds: Record<number, SnapMemberId> = {};
  let slot = 0;
  const push = (id: SnapMemberId | null | undefined) => {
    if (slot >= 4) return;
    if (!id || Object.values(seeds).includes(id)) return;
    if (id !== 'canvas' && isGlobalOverlaySceneId(id)) return;
    seeds[slot++] = id;
  };

  push(params.primaryTarget);
  push(params.primarySel);
  if (params.secondarySel) push(params.secondarySel);

  const otherOpenTabs = [...params.openTabs]
    .filter(tab => !isGlobalOverlaySceneId(tab.id))
    .sort((a, b) => b.lastUsed - a.lastUsed);
  for (const tab of otherOpenTabs) {
    if (slot >= 4) break;
    push(tab.id);
  }

  if (params.secondaryIsOpenCanvas) {
    push('canvas');
  }

  return seeds;
}

export interface SavedSnapLayout {
  template: SnapMultiTemplate;
  tree: SnapNode;
  members: Record<number, SnapMemberId>;
  focusedCell: number;
}

export interface WorkbenchSnapState {
  active: boolean;
  /** True when multi-pane snap was temporarily suspended for a full-screen global page. */
  suspendedForGlobalPage: boolean;
  template: SnapMultiTemplate;
  tree: SnapNode;
  members: Record<number, SnapMemberId>;
  focusedCell: number;
  savedBeforeMaximize: SavedSnapLayout | null;

  snapMember: (
    memberId: SnapMemberId,
    template: SnapTemplate,
    targetCell: number,
    options?: ProjectSnapOptions & { seedMembers?: Record<number, SnapMemberId> },
  ) => void;
  placeMemberInCell: (memberId: SnapMemberId, targetCell: number) => void;
  focusCell: (cell: number) => void;
  focusMember: (memberId: SnapMemberId) => boolean;
  removeCell: (cell: number) => SnapMemberId | null;
  removeMember: (memberId: SnapMemberId) => void;
  setTree: (tree: SnapNode) => void;
  resetRatios: () => void;
  toggleMaximizeCell: (cell: number) => { exited: boolean; focusedMember: SnapMemberId | null };
  suspendForGlobalPage: () => void;
  resumeFromGlobalPage: () => boolean;
  exitSnapMode: () => void;
}

function cloneTree(node: SnapNode): SnapNode {
  if ('cell' in node) return { cell: node.cell };
  return { axis: node.axis, ratio: node.ratio, children: [cloneTree(node.children[0]), cloneTree(node.children[1])] };
}

function initialState() {
  return {
    active: false,
    suspendedForGlobalPage: false,
    template: 'wide-left' as SnapMultiTemplate,
    tree: createSnapTree('wide-left'),
    members: {} as Record<number, SnapMemberId>,
    focusedCell: 0,
    savedBeforeMaximize: null as SavedSnapLayout | null,
  };
}

export const useWorkbenchSnapStore = create<WorkbenchSnapState>((set, get) => ({
  ...initialState(),

  snapMember: (memberId, template, targetCell, options) => {
    const state = get();
    if (template === 'single') {
      if (state.active) {
        set({
          active: false,
          suspendedForGlobalPage: false,
          savedBeforeMaximize: {
            template: state.template,
            tree: cloneTree(state.tree),
            members: { ...state.members },
            focusedCell: state.focusedCell,
          },
        });
      }
      return;
    }

    const baseTemplate: SnapTemplate = state.active ? state.template : 'single';
    const baseTree = state.active ? state.tree : createSnapTree('single');
    const baseMembers: Record<number, SnapMemberId> = state.active
      ? state.members
      : (options?.seedMembers ?? {});

    const projected = projectSnapLayout(
      baseTemplate,
      baseTree,
      baseMembers,
      memberId,
      template,
      targetCell,
      options,
    );

    set({
      active: true,
      suspendedForGlobalPage: false,
      template: projected.template as SnapMultiTemplate,
      tree: projected.tree,
      members: projected.members,
      focusedCell: targetCell,
      savedBeforeMaximize: null,
    });
  },

  placeMemberInCell: (memberId, targetCell) => {
    const state = get();
    if (!state.active) return;
    const total = snapCellCount(state.template);
    if (targetCell < 0 || targetCell >= total) return;

    const nextMembers = { ...state.members };
    let fromCell: number | null = null;
    for (const [cellKey, existing] of Object.entries(nextMembers)) {
      if (existing === memberId) {
        fromCell = Number(cellKey);
        break;
      }
    }

    const displaced = nextMembers[targetCell];
    if (fromCell !== null) {
      if (displaced && displaced !== memberId) {
        nextMembers[fromCell] = displaced;
      } else {
        delete nextMembers[fromCell];
      }
    }
    nextMembers[targetCell] = memberId;

    set({
      members: nextMembers,
      focusedCell: targetCell,
      suspendedForGlobalPage: false,
    });
  },

  focusCell: (cell) => {
    const state = get();
    if (!state.active || state.focusedCell === cell) return;
    set({ focusedCell: cell });
  },

  focusMember: (memberId) => {
    const state = get();
    if (!state.active) return false;
    for (const [cellKey, existing] of Object.entries(state.members)) {
      if (existing === memberId) {
        set({ focusedCell: Number(cellKey) });
        return true;
      }
    }
    return false;
  },

  removeCell: (cell) => {
    const state = get();
    if (!state.active) return null;
    const nextMembers = { ...state.members };
    delete nextMembers[cell];
    const remainingEntries = Object.entries(nextMembers).sort((a, b) => Number(a[0]) - Number(b[0]));

    if (remainingEntries.length <= 1) {
      const survivor = remainingEntries[0]?.[1] ?? null;
      set({
        ...initialState(),
        savedBeforeMaximize: null,
      });
      return survivor;
    }

    const nextFocused = nextMembers[state.focusedCell]
      ? state.focusedCell
      : Number(remainingEntries[0][0]);
    set({ members: nextMembers, focusedCell: nextFocused });
    return nextMembers[nextFocused] ?? null;
  },

  removeMember: (memberId) => {
    const state = get();
    if (!state.active && !state.suspendedForGlobalPage) return;
    for (const [cellKey, existing] of Object.entries(state.members)) {
      if (existing === memberId) {
        get().removeCell(Number(cellKey));
        return;
      }
    }
  },

  setTree: (tree) => {
    if (!get().active) return;
    set({ tree });
  },

  resetRatios: () => {
    const state = get();
    if (!state.active) return;
    set({ tree: createSnapTree(state.template) });
  },

  toggleMaximizeCell: (cell) => {
    const state = get();
    if (state.active) {
      const focusedMember = state.members[cell] ?? state.members[state.focusedCell] ?? null;
      set({
        active: false,
        suspendedForGlobalPage: false,
        savedBeforeMaximize: {
          template: state.template,
          tree: cloneTree(state.tree),
          members: { ...state.members },
          focusedCell: cell,
        },
      });
      return { exited: true, focusedMember };
    }

    if (state.savedBeforeMaximize) {
      const saved = state.savedBeforeMaximize;
      set({
        active: true,
        suspendedForGlobalPage: false,
        template: saved.template,
        tree: cloneTree(saved.tree),
        members: { ...saved.members },
        focusedCell: saved.focusedCell,
        savedBeforeMaximize: null,
      });
      return { exited: false, focusedMember: saved.members[saved.focusedCell] ?? null };
    }

    return { exited: false, focusedMember: null };
  },

  suspendForGlobalPage: () => {
    const state = get();
    if (!state.active) return;
    set({ active: false, suspendedForGlobalPage: true });
  },

  resumeFromGlobalPage: () => {
    const state = get();
    if (!state.suspendedForGlobalPage) return false;
    set({ active: true, suspendedForGlobalPage: false });
    return true;
  },

  exitSnapMode: () => {
    set(initialState());
  },
}));

export function resetWorkbenchSnapStoreForTest(): void {
  useWorkbenchSnapStore.setState(initialState());
}
