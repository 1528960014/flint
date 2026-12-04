/**
 * Binary split-tree layout engine and hysteresis snap tracker for tiled
 * multi-pane workbench layouts (2 to 4 non-overlapping cells).
 */

export const SNAP_PANE_GAP = 6;

export const SNAP_MIN_CELL = {
  width: 240,
  height: 180,
} as const;

export const SNAP_TEMPLATES = [
  'halves',
  'wide-left',
  'columns',
  'stack-left',
  'stack-right',
  'quarters',
] as const;

export type SnapMultiTemplate = (typeof SNAP_TEMPLATES)[number];
export type SnapTemplate = 'single' | SnapMultiTemplate;

export type SnapNode =
  | { cell: number }
  | { axis: 'column' | 'row'; ratio: number; children: [SnapNode, SnapNode] };

export interface SnapRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SnapDivider {
  axis: 'column' | 'row';
  path: string;
  ratio: number;
  area: SnapRect;
  rect: SnapRect;
}

export interface SnapTemplateMeta {
  id: SnapMultiTemplate;
  labelZh: string;
  labelEn: string;
}

export const SNAP_TEMPLATE_META: readonly SnapTemplateMeta[] = [
  { id: 'halves', labelZh: '左右各半', labelEn: 'Two columns' },
  { id: 'wide-left', labelZh: '左右 2:1', labelEn: 'Wide left 2:1' },
  { id: 'columns', labelZh: '三列', labelEn: 'Three columns' },
  { id: 'stack-left', labelZh: '左上下与右半', labelEn: 'Left stack & right' },
  { id: 'stack-right', labelZh: '左半与右上下', labelEn: 'Left & right stack' },
  { id: 'quarters', labelZh: '四宫格', labelEn: 'Four quarters' },
];

export type SnapDropTarget =
  | {
      kind: 'snap';
      template: SnapTemplate;
      cell: number;
      splitSide?: 'left' | 'right';
      fullHeightSide?: 'left' | 'right';
      labelKey: 'leftHalf' | 'rightHalf' | 'topFull' | 'cornerSplit';
      templateMeta?: SnapTemplateMeta;
      side?: 'left' | 'right';
      vertical?: 'top' | 'bottom';
    }
  | {
      kind: 'cell';
      cell: number;
      memberId: string | null;
      previewRect: SnapRect;
    };

export function snapCellCount(template: SnapTemplate): number {
  if (template === 'single') return 1;
  if (template === 'quarters') return 4;
  if (template === 'columns' || template === 'stack-left' || template === 'stack-right') return 3;
  return 2;
}

export function createSnapTree(template: SnapTemplate): SnapNode {
  switch (template) {
    case 'single':
      return { cell: 0 };
    case 'halves':
      return { axis: 'column', ratio: 0.5, children: [{ cell: 0 }, { cell: 1 }] };
    case 'wide-left':
      return { axis: 'column', ratio: 0.62, children: [{ cell: 0 }, { cell: 1 }] };
    case 'columns':
      return {
        axis: 'column',
        ratio: 1 / 3,
        children: [
          { cell: 0 },
          { axis: 'column', ratio: 0.5, children: [{ cell: 1 }, { cell: 2 }] },
        ],
      };
    case 'stack-left':
      return {
        axis: 'column',
        ratio: 0.5,
        children: [
          { axis: 'row', ratio: 0.5, children: [{ cell: 0 }, { cell: 1 }] },
          { cell: 2 },
        ],
      };
    case 'stack-right':
      return {
        axis: 'column',
        ratio: 0.55,
        children: [
          { cell: 0 },
          { axis: 'row', ratio: 0.5, children: [{ cell: 1 }, { cell: 2 }] },
        ],
      };
    case 'quarters':
      return {
        axis: 'column',
        ratio: 0.5,
        children: [
          { axis: 'row', ratio: 0.5, children: [{ cell: 0 }, { cell: 2 }] },
          { axis: 'row', ratio: 0.5, children: [{ cell: 1 }, { cell: 3 }] },
        ],
      };
  }
}

function childAreas(
  node: Exclude<SnapNode, { cell: number }>,
  area: SnapRect,
  gap: number,
): [SnapRect, SnapRect] {
  if (node.axis === 'column') {
    const avail = Math.max(0, area.width - gap);
    const first = Math.round(avail * node.ratio);
    const second = Math.max(0, avail - first);
    return [
      { x: area.x, y: area.y, width: first, height: area.height },
      { x: area.x + first + gap, y: area.y, width: second, height: area.height },
    ];
  }
  const avail = Math.max(0, area.height - gap);
  const first = Math.round(avail * node.ratio);
  const second = Math.max(0, avail - first);
  return [
    { x: area.x, y: area.y, width: area.width, height: first },
    { x: area.x, y: area.y + first + gap, width: area.width, height: second },
  ];
}

export function computeSnapCells(
  tree: SnapNode,
  size: Pick<SnapRect, 'width' | 'height'>,
  gap = SNAP_PANE_GAP,
): SnapRect[] {
  const cells: SnapRect[] = [];
  const visit = (node: SnapNode, area: SnapRect) => {
    if ('cell' in node) {
      cells[node.cell] = area;
      return;
    }
    const [a, b] = childAreas(node, area, gap);
    visit(node.children[0], a);
    visit(node.children[1], b);
  };
  visit(tree, { x: 0, y: 0, width: size.width, height: size.height });
  return cells;
}

export function computeSnapDividers(
  tree: SnapNode,
  size: Pick<SnapRect, 'width' | 'height'>,
  gap = SNAP_PANE_GAP,
): SnapDivider[] {
  const dividers: SnapDivider[] = [];
  const visit = (node: SnapNode, area: SnapRect, path: string) => {
    if ('cell' in node) return;
    const [a, b] = childAreas(node, area, gap);
    const rect: SnapRect =
      node.axis === 'column'
        ? { x: a.x + a.width, y: area.y, width: gap, height: area.height }
        : { x: area.x, y: a.y + a.height, width: area.width, height: gap };
    dividers.push({ axis: node.axis, path, ratio: node.ratio, area, rect });
    visit(node.children[0], a, `${path}0`);
    visit(node.children[1], b, `${path}1`);
  };
  visit(tree, { x: 0, y: 0, width: size.width, height: size.height }, '');
  return dividers;
}

function minExtent(node: SnapNode, axis: 'column' | 'row'): number {
  if ('cell' in node) return axis === 'column' ? SNAP_MIN_CELL.width : SNAP_MIN_CELL.height;
  const a = minExtent(node.children[0], axis);
  const b = minExtent(node.children[1], axis);
  return node.axis === axis ? a + b + SNAP_PANE_GAP : Math.max(a, b);
}

export function resizeSnapTree(
  tree: SnapNode,
  divider: SnapDivider,
  nextRatio: number,
  gap = SNAP_PANE_GAP,
): SnapNode {
  const update = (node: SnapNode, depth: number): SnapNode => {
    if ('cell' in node) return node;
    if (depth === divider.path.length) {
      const extent = Math.max(1, (node.axis === 'column' ? divider.area.width : divider.area.height) - gap);
      const minA = Math.min(0.42, minExtent(node.children[0], node.axis) / extent);
      const minB = Math.min(0.42, minExtent(node.children[1], node.axis) / extent);
      const clamped = Math.max(minA, Math.min(1 - minB, nextRatio));
      return { ...node, ratio: clamped };
    }
    const idx = Number(divider.path[depth]);
    return {
      ...node,
      children: node.children.map((child, i) => (i === idx ? update(child, depth + 1) : child)) as [
        SnapNode,
        SnapNode,
      ],
    };
  };
  return update(tree, 0);
}

export interface ProjectSnapOptions {
  splitSide?: 'left' | 'right';
  fullHeightSide?: 'left' | 'right';
}

/**
 * Projects a member into a target template/cell while preserving existing
 * members and opposite-side ratios on local corner/edge splits.
 */
export function projectSnapLayout<T extends string>(
  prevTemplate: SnapTemplate,
  prevTree: SnapNode,
  prevMembers: Record<number, T>,
  memberId: T,
  targetTemplate: SnapTemplate,
  targetCell: number,
  options: ProjectSnapOptions = {},
): { template: SnapTemplate; tree: SnapNode; members: Record<number, T> } {
  if (targetTemplate === 'single') {
    return {
      template: 'single',
      tree: createSnapTree('single'),
      members: { 0: memberId },
    };
  }

  const same = prevTemplate === targetTemplate;
  let nextTree = same ? prevTree : createSnapTree(targetTemplate);
  const nextMembers: Record<number, T> = same ? { ...prevMembers } : {};

  let prevSelfCell: number | null = null;
  for (const [cellKey, existing] of Object.entries(prevMembers)) {
    if (existing === memberId) {
      prevSelfCell = Number(cellKey);
    }
  }
  for (const [cellKey, existing] of Object.entries(nextMembers)) {
    if (existing === memberId) delete nextMembers[Number(cellKey)];
  }

  if (!same) {
    const changedSide = options.splitSide ?? options.fullHeightSide;
    if (changedSide && 'children' in prevTree && 'children' in nextTree) {
      nextTree = { ...nextTree, ratio: prevTree.ratio };
      const preservedSide = changedSide === 'left' ? 1 : 0;
      const oldBranch = prevTree.children[preservedSide];
      const newBranch = nextTree.children[preservedSide];
      if ('ratio' in oldBranch && 'ratio' in newBranch) {
        nextTree = {
          ...nextTree,
          children: nextTree.children.map((ch, idx) =>
            idx === preservedSide ? { ...newBranch, ratio: oldBranch.ratio } : ch,
          ) as [SnapNode, SnapNode],
        };
      }
      const oldCells = computeSnapCells(prevTree, { width: 1000, height: 1000 }, 0);
      const newCells = computeSnapCells(nextTree, { width: 1000, height: 1000 }, 0);
      for (const [oldCellKey, member] of Object.entries(prevMembers)) {
        if (member === memberId) continue;
        const a = oldCells[Number(oldCellKey)];
        if (!a) continue;
        const best = newCells
          .map((b, cell) => ({
            cell,
            overlap:
              Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
              Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)),
          }))
          .filter(candidate => candidate.overlap > 0 && candidate.cell !== targetCell && !nextMembers[candidate.cell])
          .sort((first, second) => second.overlap - first.overlap)[0];
        if (best) nextMembers[best.cell] = member;
      }
    } else {
      const count = snapCellCount(targetTemplate);
      const available: number[] = [];
      for (let i = 0; i < count; i++) {
        if (i !== targetCell) available.push(i);
      }
      Object.values(prevMembers)
        .filter(member => member !== memberId)
        .forEach((member, idx) => {
          if (available[idx] !== undefined) nextMembers[available[idx]] = member;
        });
    }
  }

  const displaced = nextMembers[targetCell];
  nextMembers[targetCell] = memberId;
  if (
    displaced &&
    displaced !== memberId &&
    prevSelfCell !== null &&
    prevSelfCell < snapCellCount(targetTemplate) &&
    !nextMembers[prevSelfCell]
  ) {
    nextMembers[prevSelfCell] = displaced;
  }

  return {
    template: targetTemplate,
    tree: nextTree,
    members: nextMembers,
  };
}

interface SnapZone {
  id: string;
  rect: SnapRect;
  target: SnapDropTarget;
}

const SNAP_RELEASE_MARGIN = 22;

function inRect(x: number, y: number, rect: SnapRect, margin = 0): boolean {
  return (
    x >= rect.x - margin &&
    x <= rect.x + rect.width + margin &&
    y >= rect.y - margin &&
    y <= rect.y + rect.height + margin
  );
}

function buildSnapZones(
  bounds: SnapRect,
  layout: { template: SnapTemplate; tree: SnapNode; members: Record<number, string> },
  draggingId: string,
): SnapZone[] {
  const edge = Math.max(52, Math.min(96, bounds.width * 0.085));
  const top = Math.max(40, Math.min(64, bounds.height * 0.085));
  const cornerW = Math.max(100, Math.min(168, bounds.width * 0.17));
  const cornerH = Math.max(88, Math.min(180, bounds.height * 0.25));
  const zones: SnapZone[] = [];

  const canSplit = ['single', 'halves', 'wide-left', 'stack-left', 'stack-right'].includes(layout.template);

  for (const side of ['left', 'right'] as const) {
    const atRight = side === 'right';
    let template: SnapMultiTemplate = 'quarters';
    if (canSplit) {
      if ((layout.template === 'stack-left' && atRight) || (layout.template === 'stack-right' && !atRight)) {
        template = 'quarters';
      } else {
        template = side === 'left' ? 'stack-left' : 'stack-right';
      }
    }
    const meta = SNAP_TEMPLATE_META.find(entry => entry.id === template);
    for (const bottom of [false, true]) {
      const cell =
        template === 'quarters'
          ? (bottom ? 2 : 0) + (atRight ? 1 : 0)
          : template === 'stack-left'
            ? bottom ? 1 : 0
            : bottom ? 2 : 1;
      zones.push({
        id: `corner-${side}-${bottom ? 'b' : 't'}`,
        rect: {
          x: bounds.x + (atRight ? bounds.width - cornerW : 0),
          y: bounds.y + (bottom ? bounds.height - cornerH : 0),
          width: cornerW,
          height: cornerH,
        },
        target: {
          kind: 'snap',
          template,
          cell,
          splitSide: canSplit ? side : undefined,
          labelKey: 'cornerSplit',
          templateMeta: meta,
          side,
          vertical: bottom ? 'bottom' : 'top',
        },
      });
    }
  }

  for (const side of ['left', 'right'] as const) {
    const atRight = side === 'right';
    const preserve = layout.template !== 'columns' && layout.template !== 'single';
    const oppositeStacked =
      preserve && (layout.template === 'quarters' || layout.template === (atRight ? 'stack-left' : 'stack-right'));
    const template: SnapMultiTemplate = oppositeStacked ? (atRight ? 'stack-left' : 'stack-right') : 'halves';
    const cell = atRight ? (oppositeStacked ? 2 : 1) : 0;
    zones.push({
      id: `edge-${side}`,
      rect: {
        x: bounds.x + (atRight ? bounds.width - edge : 0),
        y: bounds.y,
        width: edge,
        height: bounds.height,
      },
      target: {
        kind: 'snap',
        template,
        cell,
        fullHeightSide: preserve ? side : undefined,
        labelKey: atRight ? 'rightHalf' : 'leftHalf',
      },
    });
  }

  zones.push({
    id: 'edge-top',
    rect: { x: bounds.x, y: bounds.y, width: bounds.width, height: top },
    target: { kind: 'snap', template: 'single', cell: 0, labelKey: 'topFull' },
  });

  const cells = computeSnapCells(layout.tree, { width: bounds.width, height: bounds.height });
  for (let i = 0; i < cells.length; i++) {
    const memberId = layout.members[i] ?? null;
    if (!cells[i] || memberId === draggingId) continue;
    const r = cells[i];
    const padX = Math.min(44, r.width * 0.15);
    const padY = Math.min(40, r.height * 0.15);
    zones.push({
      id: `cell-swap-${i}`,
      rect: {
        x: bounds.x + r.x + padX,
        y: bounds.y + r.y + padY,
        width: Math.max(20, r.width - padX * 2),
        height: Math.max(20, r.height - padY * 2),
      },
      target: {
        kind: 'cell',
        cell: i,
        memberId,
        previewRect: r,
      },
    });
  }

  return zones;
}

export function createSnapTracker() {
  let activeId: string | null = null;
  return {
    reset() {
      activeId = null;
    },
    hit(
      x: number,
      y: number,
      bounds: SnapRect,
      layout: { template: SnapTemplate; tree: SnapNode; members: Record<number, string> },
      draggingId: string,
    ): SnapDropTarget | null {
      if (!inRect(x, y, bounds, 8)) {
        activeId = null;
        return null;
      }
      const zones = buildSnapZones(bounds, layout, draggingId);
      const candidate = zones.find(zone => inRect(x, y, zone.rect, 0));
      const active = zones.find(zone => zone.id === activeId);
      const isEdgeOrCorner = Boolean(
        active && (active.id.startsWith('edge-') || active.id.startsWith('corner-')),
      );
      const retain = isEdgeOrCorner && active
        ? inRect(x, y, active.rect, SNAP_RELEASE_MARGIN)
          && (!candidate || zones.indexOf(candidate) >= zones.indexOf(active))
        : false;
      const selected = retain ? active : candidate;
      activeId = selected?.id ?? null;
      return selected?.target ?? null;
    },
  };
}
