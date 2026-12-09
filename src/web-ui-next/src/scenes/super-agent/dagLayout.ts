import type { MissionNodeView, WorkflowDraftView } from '@/domains/stores/orchestrationStore';
import type { DagEdgeLayout, DagGraphLayout, DagNodeLayout } from './types';

interface RawDagItem {
  id: string;
  title: string;
  subtitle: string;
  status: DagNodeLayout['status'];
  kind: DagNodeLayout['kind'];
  dependsOn: readonly string[];
  artifactCount: number;
}

const NODE_WIDTH = 224;
const NODE_HEIGHT = 86;
const LAYER_GAP_X = 68;
const ROW_GAP_Y = 18;
const CANVAS_PAD = 20;

function computeLayeredGraph(items: readonly RawDagItem[]): DagGraphLayout {
  if (items.length === 0) {
    return { nodes: [], edges: [], width: 0, height: 0, layerCount: 0 };
  }

  const byId = new Map<string, RawDagItem>();
  for (const item of items) {
    byId.set(item.id, item);
  }

  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const item of items) {
    inDegree.set(item.id, 0);
    children.set(item.id, []);
  }

  for (const item of items) {
    const validDeps = [...new Set(item.dependsOn.filter(depId => depId !== item.id && byId.has(depId)))];
    inDegree.set(item.id, validDeps.length);
    for (const depId of validDeps) {
      children.get(depId)?.push(item.id);
    }
  }

  // Kahn's topological layering with cycle-safe fallback
  const layerById = new Map<string, number>();
  const queue: string[] = [];
  for (const item of items) {
    if ((inDegree.get(item.id) ?? 0) === 0) {
      queue.push(item.id);
      layerById.set(item.id, 0);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const currentId = queue[head++]!;
    const currentLayer = layerById.get(currentId) ?? 0;
    for (const childId of children.get(currentId) ?? []) {
      const nextLayer = Math.max(layerById.get(childId) ?? 0, currentLayer + 1);
      layerById.set(childId, nextLayer);
      const nextIn = (inDegree.get(childId) ?? 1) - 1;
      inDegree.set(childId, nextIn);
      if (nextIn === 0) {
        queue.push(childId);
      }
    }
  }

  // Fallback for cyclic nodes so layout always terminates deterministically
  let maxLayer = 0;
  for (const layer of layerById.values()) {
    if (layer > maxLayer) maxLayer = layer;
  }
  for (const item of items) {
    if (!layerById.has(item.id)) {
      const depLayers = item.dependsOn
        .map(depId => layerById.get(depId))
        .filter((lvl): lvl is number => typeof lvl === 'number');
      const fallbackLayer = depLayers.length > 0 ? Math.max(...depLayers) + 1 : maxLayer;
      layerById.set(item.id, fallbackLayer);
      if (fallbackLayer > maxLayer) maxLayer = fallbackLayer;
    }
  }

  const columns = new Map<number, RawDagItem[]>();
  for (const item of items) {
    const layer = layerById.get(item.id) ?? 0;
    const bucket = columns.get(layer) ?? [];
    bucket.push(item);
    columns.set(layer, bucket);
  }

  const nodes: DagNodeLayout[] = [];
  const nodeById = new Map<string, DagNodeLayout>();
  let maxRows = 0;

  for (let layer = 0; layer <= maxLayer; layer += 1) {
    const bucket = columns.get(layer) ?? [];
    if (bucket.length > maxRows) maxRows = bucket.length;
    bucket.forEach((item, row) => {
      const node: DagNodeLayout = {
        id: item.id,
        title: item.title,
        subtitle: item.subtitle,
        status: item.status,
        kind: item.kind,
        layer,
        row,
        x: CANVAS_PAD + layer * (NODE_WIDTH + LAYER_GAP_X),
        y: CANVAS_PAD + row * (NODE_HEIGHT + ROW_GAP_Y),
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        dependencyCount: item.dependsOn.filter(depId => depId !== item.id && byId.has(depId)).length,
        artifactCount: item.artifactCount,
      };
      nodes.push(node);
      nodeById.set(node.id, node);
    });
  }

  const edges: DagEdgeLayout[] = [];
  for (const item of items) {
    const target = nodeById.get(item.id);
    if (!target) continue;
    const uniqueDeps = [...new Set(item.dependsOn)];
    for (const depId of uniqueDeps) {
      if (depId === item.id) continue;
      const source = nodeById.get(depId);
      if (!source) continue;
      const x1 = source.x + source.width;
      const y1 = source.y + source.height / 2;
      const x2 = target.x;
      const y2 = target.y + target.height / 2;
      const dx = Math.max(28, Math.abs(x2 - x1) * 0.45);
      const pathD = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      edges.push({
        id: `${source.id}->${target.id}`,
        fromId: source.id,
        toId: target.id,
        pathD,
        active: source.status === 'running' || target.status === 'running',
      });
    }
  }

  const layerCount = maxLayer + 1;
  const width = CANVAS_PAD * 2 + layerCount * NODE_WIDTH + Math.max(0, layerCount - 1) * LAYER_GAP_X;
  const height = CANVAS_PAD * 2 + maxRows * NODE_HEIGHT + Math.max(0, maxRows - 1) * ROW_GAP_Y;

  return { nodes, edges, width, height, layerCount };
}

export function computeMissionDagLayout(missions: readonly MissionNodeView[]): DagGraphLayout {
  return computeLayeredGraph(
    missions.map(m => ({
      id: m.missionId,
      title: m.title,
      subtitle: m.leadAssistantId,
      status: m.status,
      kind: m.kind,
      dependsOn: m.dependsOnMissionIds,
      artifactCount: m.artifacts.length,
    })),
  );
}

export function computeDraftDagLayout(draft: WorkflowDraftView): DagGraphLayout {
  return computeLayeredGraph(
    draft.steps.map(step => ({
      id: step.id,
      title: step.title,
      subtitle: step.leadAssistantId,
      status: 'draft',
      kind: 'draft',
      dependsOn: step.dependsOnStepIds,
      artifactCount: 0,
    })),
  );
}
