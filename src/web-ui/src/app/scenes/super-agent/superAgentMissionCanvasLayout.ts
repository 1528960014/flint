import type {
  ApprovalItem,
  DelegationRecord,
  MissionRecord,
  WorkerRunRecord,
  WorkflowDraftRecord,
  WorkflowDraftStep,
} from '@/core/super-agent';
import {
  deriveMissionEffectiveStatus,
  humanizeMissionSummary,
  isActiveDelegationStatus,
  isActiveWorkerStatus,
  matchesAssistantId,
  shortEngineBadge,
  stripMarkdownSummary,
  type AssistantViewItem,
} from './superAgentViewModel';

export type CanvasNodeTone = 'draft' | 'running' | 'warn' | 'ok' | 'danger' | 'idle';
export type CanvasNodeKind = 'draft_step' | 'mission' | 'worker' | 'approval' | 'synthesis';

export interface CanvasMissionEntry {
  mission: MissionRecord;
  delegation?: DelegationRecord;
  effectiveStatus: MissionRecord['status'];
  owner?: AssistantViewItem;
  summary: string;
  workers: WorkerRunRecord[];
  approvals: ApprovalItem[];
  artifactCount: number;
}

export interface CanvasScope {
  id: string;
  kind: 'draft' | 'live';
  title: string;
  subtitle: string;
  workflowId?: string;
  draft?: WorkflowDraftRecord;
  entries: CanvasMissionEntry[];
  isParallelRace: boolean;
  runningCount: number;
  approvalCount: number;
  completedCount: number;
  failedCount: number;
  totalCount: number;
  updatedAtMs: number;
}

export interface CanvasGraphNode {
  id: string;
  kind: CanvasNodeKind;
  stepId?: string;
  title: string;
  subtitle: string;
  ownerName: string;
  engineLabel: string;
  tone: CanvasNodeTone;
  statusLabel: string;
  readonly?: boolean;
  column: number;
  x: number;
  y: number;
  width: number;
  height: number;
  assistantId?: string;
  assistant?: AssistantViewItem;
  draftStep?: WorkflowDraftStep;
  mission?: MissionRecord;
  delegation?: DelegationRecord;
  worker?: WorkerRunRecord;
  approval?: ApprovalItem;
  workerCount?: number;
  workersExpanded?: boolean;
  artifactCount?: number;
}

export interface CanvasGraphEdge {
  id: string;
  from: string;
  to: string;
  fromStepId?: string;
  toStepId?: string;
  tone: CanvasNodeTone;
  animated: boolean;
  dashed: boolean;
  removable: boolean;
  path: string;
  midX: number;
  midY: number;
}

export interface CanvasGroupBox {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasGraphLayout {
  nodes: CanvasGraphNode[];
  edges: CanvasGraphEdge[];
  groups: CanvasGroupBox[];
  width: number;
  height: number;
}

export const NODE_W = 256;
export const NODE_H = 108;
export const SUB_NODE_W = 224;
export const SUB_NODE_H = 88;
export const SYNTH_W = 204;
export const SYNTH_H = 82;

const COL_GAP = 76;
const ROW_GAP = 26;
const PAD_X = 36;
const PAD_Y = 36;

function missionTone(status: MissionRecord['status']): CanvasNodeTone {
  switch (status) {
    case 'running':
      return 'running';
    case 'needs_approval':
    case 'interrupted':
      return 'warn';
    case 'completed':
      return 'ok';
    case 'failed':
    case 'cancelled':
      return 'danger';
    default:
      return 'idle';
  }
}

function missionStatusLabel(status: MissionRecord['status']): string {
  switch (status) {
    case 'planned':
      return '待接力';
    case 'running':
      return '推进中';
    case 'needs_approval':
      return '待拍板';
    case 'interrupted':
      return '已中断';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
    default:
      return status;
  }
}

function workerTone(status: WorkerRunRecord['status']): CanvasNodeTone {
  if (isActiveWorkerStatus(status)) return 'running';
  if (status === 'ready_for_approval' || status === 'interrupted') return 'warn';
  if (status === 'completed' || status === 'merged') return 'ok';
  if (status === 'failed' || status === 'stopped') return 'danger';
  return 'idle';
}

function workerStatusLabel(status: WorkerRunRecord['status']): string {
  switch (status) {
    case 'queued':
      return '排队中';
    case 'starting':
    case 'running':
      return '执行中';
    case 'waiting':
      return '等待中';
    case 'ready_for_approval':
      return '待拍板';
    case 'interrupted':
      return '已中断';
    case 'merged':
      return '已合并';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'stopped':
      return '已停止';
    default:
      return status;
  }
}

export function buildBezierPath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): { path: string; midX: number; midY: number } {
  const dx = Math.max(44, Math.abs(x2 - x1) * 0.48);
  const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  return {
    path,
    midX: (x1 + x2) / 2,
    midY: (y1 + y2) / 2,
  };
}

function cleanStepTitleForScope(raw: string): string {
  return raw
    .replace(/^\[(实现|独立挑刺|赛马\s*·\s*[^\]]+|\d+\/\d+\s*[^\]]+)\]\s*/u, '')
    .trim();
}

export function deriveScopeTitle(
  workflowId: string | undefined,
  entries: CanvasMissionEntry[],
  isParallelRace: boolean,
): string {
  const firstClean = cleanStepTitleForScope(entries[0]?.mission.title ?? '');
  if (entries.length === 1) {
    return entries[0].mission.title;
  }
  if (workflowId?.includes('implement_review')) {
    return firstClean ? `实现+挑刺 · ${firstClean}` : '实现 + 独立挑刺';
  }
  if (workflowId?.includes('three_stage_relay')) {
    return firstClean ? `三段接力 · ${firstClean}` : '三段接力';
  }
  if (isParallelRace) {
    return firstClean ? `赛马 · ${firstClean}` : `多模型赛马 (${entries.length}路)`;
  }
  return firstClean || `协作流 (${entries.length}步)`;
}

export interface CollectCanvasScopesParams {
  missions: MissionRecord[];
  workers: WorkerRunRecord[];
  delegations: DelegationRecord[];
  approvals: ApprovalItem[];
  workflowDrafts: WorkflowDraftRecord[];
  hiddenMissionIds: string[];
  assistantLookup: AssistantViewItem[];
  artifactCountByMission?: ReadonlyMap<string, number>;
}

/**
 * Groups drafts + live missions into focused single-operation scopes:
 * 1. Editable workflow drafts (Chief-proposed or user-authored) come first.
 * 2. Missions sharing a `workflowId` are ALWAYS grouped together (so parallel races stay unified).
 * 3. Missions linked by `dependsOnMissionIds` without a shared `workflowId` are grouped by connected component.
 * 4. Standalone missions form focused single-node scopes.
 */
export function collectCanvasScopes({
  missions,
  workers,
  delegations,
  approvals,
  workflowDrafts,
  hiddenMissionIds,
  assistantLookup,
  artifactCountByMission,
}: CollectCanvasScopesParams): CanvasScope[] {
  const hiddenSet = new Set(hiddenMissionIds);
  const liveWorkers = workers.filter((w) => !w.supersededBy);
  const activeApprovals = approvals.filter(
    (a) => a.status === 'pending' || a.status === 'applying' || a.status === 'needs_review',
  );
  const delegationByMission = new Map<string, DelegationRecord>(
    delegations.map((d) => [d.missionId, d]),
  );

  const findAssistant = (candidateId: string): AssistantViewItem | undefined =>
    assistantLookup.find((a) => matchesAssistantId(candidateId, a));

  const visibleEntries: CanvasMissionEntry[] = [];
  for (const mission of missions) {
    const delegation = delegationByMission.get(mission.id);
    const effectiveStatus = deriveMissionEffectiveStatus(mission, liveWorkers, delegation, activeApprovals);
    const isTerminalHidden =
      hiddenSet.has(mission.id)
      && (
        effectiveStatus === 'failed'
        || effectiveStatus === 'cancelled'
        || effectiveStatus === 'completed'
        || effectiveStatus === 'interrupted'
      );
    if (isTerminalHidden) continue;
    visibleEntries.push({
      mission,
      delegation,
      effectiveStatus,
      owner: findAssistant(mission.leadAssistantId),
      summary: humanizeMissionSummary(mission, liveWorkers, delegation),
      workers: liveWorkers.filter((w) => w.missionId === mission.id),
      approvals: activeApprovals.filter((a) => a.missionId === mission.id),
      artifactCount: artifactCountByMission?.get(mission.id) ?? 0,
    });
  }

  const scopes: CanvasScope[] = [];

  // 1. Draft scopes (newest updated first)
  const activeDrafts = workflowDrafts
    .filter((d) => d.status === 'draft')
    .sort((a, b) => Date.parse(b.updatedAt || '0') - Date.parse(a.updatedAt || '0'));

  for (const draft of activeDrafts) {
    scopes.push({
      id: `draft:${draft.id}`,
      kind: 'draft',
      title: draft.title || '未命名规划',
      subtitle: draft.source === 'chief' ? 'Super Agent 规划草案' : '待启动规划',
      draft,
      entries: [],
      isParallelRace:
        draft.steps.length >= 2
        && draft.steps.every((s) => !(s.dependsOnStepIds?.length)),
      runningCount: 0,
      approvalCount: 0,
      completedCount: 0,
      failedCount: 0,
      totalCount: draft.steps.length,
      updatedAtMs: Date.parse(draft.updatedAt || '0') || Date.now(),
    });
  }

  // 2. Group visible missions via union-find across (a) shared workflowId and (b) dependsOnMissionIds
  const entryById = new Map(visibleEntries.map((e) => [e.mission.id, e]));
  const parent = new Map<string, string>();
  const findRoot = (id: string): string => {
    let cur = id;
    while (parent.get(cur) && parent.get(cur) !== cur) {
      cur = parent.get(cur)!;
    }
    let walk = id;
    while (parent.get(walk) && parent.get(walk) !== cur) {
      const next = parent.get(walk)!;
      parent.set(walk, cur);
      walk = next;
    }
    return cur;
  };
  const union = (a: string, b: string) => {
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const entry of visibleEntries) {
    parent.set(entry.mission.id, entry.mission.id);
  }

  const firstByWorkflowId = new Map<string, string>();
  for (const entry of visibleEntries) {
    const wfId = entry.mission.workflowId?.trim();
    if (wfId) {
      const anchor = firstByWorkflowId.get(wfId);
      if (anchor) {
        union(anchor, entry.mission.id);
      } else {
        firstByWorkflowId.set(wfId, entry.mission.id);
      }
    }
    for (const depId of entry.mission.dependsOnMissionIds ?? []) {
      if (entryById.has(depId)) {
        union(depId, entry.mission.id);
      }
    }
  }

  const grouped = new Map<string, CanvasMissionEntry[]>();
  for (const entry of visibleEntries) {
    const root = findRoot(entry.mission.id);
    const list = grouped.get(root);
    if (list) list.push(entry);
    else grouped.set(root, [entry]);
  }

  const liveScopes: CanvasScope[] = [];
  for (const [rootId, list] of grouped.entries()) {
    list.sort((a, b) => Date.parse(a.mission.createdAt || '0') - Date.parse(b.mission.createdAt || '0'));
    const wfId = list.find((e) => e.mission.workflowId?.trim())?.mission.workflowId?.trim();
    const entryIds = new Set(list.map((e) => e.mission.id));
    const hasInternalDeps = list.some((e) =>
      (e.mission.dependsOnMissionIds ?? []).some((d) => entryIds.has(d)),
    );
    const isParallelRace = list.length >= 2 && !hasInternalDeps;

    const runningCount = list.filter((e) => e.effectiveStatus === 'running').length;
    const approvalCount = list.filter((e) => e.effectiveStatus === 'needs_approval' || e.approvals.length > 0).length;
    const completedCount = list.filter((e) => e.effectiveStatus === 'completed').length;
    const failedCount = list.filter(
      (e) => e.effectiveStatus === 'failed' || e.effectiveStatus === 'cancelled' || e.effectiveStatus === 'interrupted',
    ).length;
    const updatedAtMs = Math.max(
      ...list.map((e) => Date.parse(e.mission.updatedAt || e.mission.createdAt || '0') || 0),
    );

    const title = deriveScopeTitle(wfId, list, isParallelRace);
    const subtitle =
      runningCount > 0
        ? `${runningCount} 项推进中`
        : approvalCount > 0
          ? `${approvalCount} 项待拍板`
          : `${completedCount}/${list.length} 已完成`;

    liveScopes.push({
      id: wfId ? `wf:${wfId}` : `mission:${rootId}`,
      kind: 'live',
      title,
      subtitle,
      workflowId: wfId,
      entries: list,
      isParallelRace,
      runningCount,
      approvalCount,
      completedCount,
      failedCount,
      totalCount: list.length,
      updatedAtMs,
    });
  }

  liveScopes.sort((a, b) => {
    const rank = (s: CanvasScope) =>
      s.runningCount > 0 ? 0 : s.approvalCount > 0 ? 1 : 2;
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return b.updatedAtMs - a.updatedAtMs;
  });

  return [...scopes, ...liveScopes];
}

export function wouldCreateStepCycle(
  steps: WorkflowDraftStep[],
  fromStepId: string,
  toStepId: string,
): boolean {
  if (fromStepId === toStepId) return true;
  // Adding edge fromStepId -> toStepId means toStepId depends on fromStepId.
  // A cycle exists if fromStepId already transitively depends on toStepId.
  const byId = new Map(steps.map((s) => [s.id, s]));
  const visited = new Set<string>();
  const stack = [fromStepId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === toStepId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const step = byId.get(cur);
    if (!step) continue;
    for (const dep of step.dependsOnStepIds ?? []) {
      stack.push(dep);
    }
  }
  return false;
}

/**
 * Deterministic layered DAG layout for a single focused scope (draft or live).
 * Uses longest-path depth assignment + barycenter vertical ordering to minimize edge crossings.
 */
export function buildMissionCanvasGraph(params: {
  scope: CanvasScope;
  assistantLookup: AssistantViewItem[];
  expandedWorkerMissionIds?: ReadonlySet<string>;
}): CanvasGraphLayout {
  const { scope, assistantLookup, expandedWorkerMissionIds } = params;
  const findAssistant = (candidateId: string): AssistantViewItem | undefined =>
    assistantLookup.find((a) => matchesAssistantId(candidateId, a));

  if (scope.kind === 'draft' && scope.draft) {
    return layoutDraftGraph(scope.draft, findAssistant);
  }
  return layoutLiveGraph(scope, expandedWorkerMissionIds);
}

function layoutDraftGraph(
  draft: WorkflowDraftRecord,
  findAssistant: (id: string) => AssistantViewItem | undefined,
): CanvasGraphLayout {
  const steps = draft.steps;
  if (steps.length === 0) {
    return { nodes: [], edges: [], groups: [], width: 560, height: 280 };
  }

  const byId = new Map(steps.map((s) => [s.id, s]));
  const depthMemo = new Map<string, number>();
  const resolveDepth = (id: string, visiting = new Set<string>()): number => {
    if (depthMemo.has(id)) return depthMemo.get(id)!;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const step = byId.get(id);
    const validDeps = (step?.dependsOnStepIds ?? []).filter((d) => byId.has(d));
    const depth =
      validDeps.length > 0
        ? Math.max(...validDeps.map((d) => resolveDepth(d, visiting) + 1))
        : 0;
    depthMemo.set(id, depth);
    return depth;
  };

  const cols = new Map<number, WorkflowDraftStep[]>();
  let maxCol = 0;
  for (const step of steps) {
    const col = resolveDepth(step.id);
    maxCol = Math.max(maxCol, col);
    const list = cols.get(col) ?? [];
    list.push(step);
    cols.set(col, list);
  }

  const maxStack = Math.max(1, ...Array.from(cols.values()).map((c) => c.length));
  const contentH = maxStack * NODE_H + Math.max(0, maxStack - 1) * ROW_GAP;
  const nodes: CanvasGraphNode[] = [];
  const yByStepId = new Map<string, number>();

  for (let col = 0; col <= maxCol; col += 1) {
    const colSteps = cols.get(col) ?? [];
    if (col > 0 && colSteps.length > 1) {
      colSteps.sort((a, b) => {
        const avgY = (s: WorkflowDraftStep) => {
          const ys = (s.dependsOnStepIds ?? [])
            .map((d) => yByStepId.get(d))
            .filter((v): v is number => v !== undefined);
          return ys.length ? ys.reduce((acc, v) => acc + v, 0) / ys.length : 0;
        };
        return avgY(a) - avgY(b);
      });
    }
    const colH = colSteps.length * NODE_H + Math.max(0, colSteps.length - 1) * ROW_GAP;
    const startY = PAD_Y + (contentH - colH) / 2;
    const x = PAD_X + col * (NODE_W + COL_GAP);

    colSteps.forEach((step, idx) => {
      const y = startY + idx * (NODE_H + ROW_GAP);
      yByStepId.set(step.id, y);
      const owner = findAssistant(step.leadAssistantId);
      const cleanSummary = stripMarkdownSummary(step.summary || '') || step.doneMeans?.trim() || '点击编辑步骤目标与验收条件';
      nodes.push({
        id: `draft:${step.id}`,
        kind: 'draft_step',
        stepId: step.id,
        title: step.title || '未命名步骤',
        subtitle: cleanSummary,
        ownerName: owner?.displayLabel ?? step.leadAssistantId,
        engineLabel: owner?.engineLabel ?? shortEngineBadge(step.modelId),
        tone: 'draft',
        statusLabel: step.readonly ? '草案 · 只读' : '草案',
        readonly: Boolean(step.readonly),
        column: col,
        x,
        y,
        width: NODE_W,
        height: NODE_H,
        assistantId: owner?.id ?? step.leadAssistantId,
        assistant: owner,
        draftStep: step,
      });
    });
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const edges: CanvasGraphEdge[] = [];
  for (const step of steps) {
    const toNode = nodeById.get(`draft:${step.id}`);
    if (!toNode) continue;
    for (const depId of step.dependsOnStepIds ?? []) {
      const fromNode = nodeById.get(`draft:${depId}`);
      if (!fromNode) continue;
      const { path, midX, midY } = buildBezierPath(
        fromNode.x + fromNode.width,
        fromNode.y + fromNode.height / 2,
        toNode.x,
        toNode.y + toNode.height / 2,
      );
      edges.push({
        id: `draft-edge:${depId}->${step.id}`,
        from: fromNode.id,
        to: toNode.id,
        fromStepId: depId,
        toStepId: step.id,
        tone: 'draft',
        animated: false,
        dashed: true,
        removable: true,
        path,
        midX,
        midY,
      });
    }
  }

  const groups: CanvasGroupBox[] = [];
  if (steps.length >= 2 && edges.length === 0) {
    const minX = Math.min(...nodes.map((n) => n.x)) - 16;
    const minY = Math.min(...nodes.map((n) => n.y)) - 30;
    const maxX = Math.max(...nodes.map((n) => n.x + n.width)) + 16;
    const maxY = Math.max(...nodes.map((n) => n.y + n.height)) + 16;
    groups.push({
      id: 'draft-parallel-group',
      label: `并行草案 · ${steps.length} 路并发`,
      x: minX,
      y: minY,
      width: maxX - minX,
      height: maxY - minY,
    });
  }

  const maxRight = Math.max(
    ...nodes.map((n) => n.x + n.width),
    ...groups.map((g) => g.x + g.width),
    420,
  );
  const maxBottom = Math.max(
    ...nodes.map((n) => n.y + n.height),
    ...groups.map((g) => g.y + g.height),
    220,
  );

  return {
    nodes,
    edges,
    groups,
    width: maxRight + PAD_X,
    height: maxBottom + PAD_Y,
  };
}

function layoutLiveGraph(
  scope: CanvasScope,
  expandedWorkerMissionIds?: ReadonlySet<string>,
): CanvasGraphLayout {
  const entries = scope.entries;
  if (entries.length === 0) {
    return { nodes: [], edges: [], groups: [], width: 560, height: 280 };
  }

  const entryById = new Map(entries.map((e) => [e.mission.id, e]));
  const depthMemo = new Map<string, number>();
  const resolveDepth = (missionId: string, visiting = new Set<string>()): number => {
    if (depthMemo.has(missionId)) return depthMemo.get(missionId)!;
    if (visiting.has(missionId)) return 0;
    visiting.add(missionId);
    const entry = entryById.get(missionId);
    const validDeps = (entry?.mission.dependsOnMissionIds ?? []).filter((d) => entryById.has(d));
    const depth =
      validDeps.length > 0
        ? Math.max(...validDeps.map((d) => resolveDepth(d, visiting) + 1))
        : 0;
    depthMemo.set(missionId, depth);
    return depth;
  };

  const cols = new Map<number, CanvasMissionEntry[]>();
  let maxMissionCol = 0;
  for (const entry of entries) {
    const col = resolveDepth(entry.mission.id);
    maxMissionCol = Math.max(maxMissionCol, col);
    const list = cols.get(col) ?? [];
    list.push(entry);
    cols.set(col, list);
  }

  // Collect optional expanded L0 workers & pending approvals
  const expandedWorkers: Array<{ entry: CanvasMissionEntry; worker: WorkerRunRecord }> = [];
  for (const entry of entries) {
    if (expandedWorkerMissionIds?.has(entry.mission.id) && entry.workers.length > 0) {
      for (const worker of entry.workers) {
        expandedWorkers.push({ entry, worker });
      }
    }
  }
  const allApprovals: Array<{ entry: CanvasMissionEntry; approval: ApprovalItem }> = [];
  for (const entry of entries) {
    for (const approval of entry.approvals) {
      allApprovals.push({ entry, approval });
    }
  }

  const maxMissionStack = Math.max(1, ...Array.from(cols.values()).map((c) => c.length));
  const missionBlockH = maxMissionStack * NODE_H + Math.max(0, maxMissionStack - 1) * ROW_GAP;
  const workerBlockH =
    expandedWorkers.length > 0
      ? expandedWorkers.length * SUB_NODE_H + (expandedWorkers.length - 1) * ROW_GAP
      : 0;
  const approvalBlockH =
    allApprovals.length > 0
      ? allApprovals.length * SUB_NODE_H + (allApprovals.length - 1) * ROW_GAP
      : 0;
  const totalH = Math.max(missionBlockH, workerBlockH, approvalBlockH, NODE_H);

  const nodes: CanvasGraphNode[] = [];
  const edges: CanvasGraphEdge[] = [];
  const groups: CanvasGroupBox[] = [];
  const yByMissionId = new Map<string, number>();

  const topPad = scope.isParallelRace ? PAD_Y + 22 : PAD_Y;

  for (let col = 0; col <= maxMissionCol; col += 1) {
    const colEntries = cols.get(col) ?? [];
    if (col > 0 && colEntries.length > 1) {
      colEntries.sort((a, b) => {
        const avgY = (e: CanvasMissionEntry) => {
          const ys = (e.mission.dependsOnMissionIds ?? [])
            .map((d) => yByMissionId.get(d))
            .filter((v): v is number => v !== undefined);
          return ys.length ? ys.reduce((acc, v) => acc + v, 0) / ys.length : 0;
        };
        return avgY(a) - avgY(b);
      });
    }
    const colH = colEntries.length * NODE_H + Math.max(0, colEntries.length - 1) * ROW_GAP;
    const startY = topPad + (totalH - colH) / 2;
    const x = PAD_X + col * (NODE_W + COL_GAP);

    colEntries.forEach((entry, idx) => {
      const y = startY + idx * (NODE_H + ROW_GAP);
      yByMissionId.set(entry.mission.id, y);
      const tone = missionTone(entry.effectiveStatus);
      const engine =
        entry.owner?.engineLabel
        ?? (entry.delegation?.engine ? shortEngineBadge(entry.delegation.engine) : '')
        ?? (entry.workers[0] ? shortEngineBadge(entry.workers[0].engine) : '');
      nodes.push({
        id: `mission:${entry.mission.id}`,
        kind: 'mission',
        title: entry.mission.title,
        subtitle: entry.summary,
        ownerName: entry.owner?.displayLabel ?? entry.mission.leadAssistantId,
        engineLabel: engine,
        tone,
        statusLabel: missionStatusLabel(entry.effectiveStatus),
        column: col,
        x,
        y,
        width: NODE_W,
        height: NODE_H,
        assistantId: entry.owner?.id ?? entry.mission.leadAssistantId,
        assistant: entry.owner,
        mission: entry.mission,
        delegation: entry.delegation,
        workerCount: entry.workers.length,
        workersExpanded: Boolean(expandedWorkerMissionIds?.has(entry.mission.id)),
        artifactCount: entry.artifactCount,
      });
    });
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  // Mission-to-mission dependency edges
  for (const entry of entries) {
    const toNode = nodeById.get(`mission:${entry.mission.id}`);
    if (!toNode) continue;
    const tone = missionTone(entry.effectiveStatus);
    const isAnimated =
      tone === 'running'
      || Boolean(entry.delegation && isActiveDelegationStatus(entry.delegation.status));
    for (const depId of entry.mission.dependsOnMissionIds ?? []) {
      const fromNode = nodeById.get(`mission:${depId}`);
      if (!fromNode) continue;
      const { path, midX, midY } = buildBezierPath(
        fromNode.x + fromNode.width,
        fromNode.y + fromNode.height / 2,
        toNode.x,
        toNode.y + toNode.height / 2,
      );
      edges.push({
        id: `edge:${fromNode.id}->${toNode.id}`,
        from: fromNode.id,
        to: toNode.id,
        tone,
        animated: isAnimated,
        dashed: entry.effectiveStatus === 'planned',
        removable: false,
        path,
        midX,
        midY,
      });
    }
  }

  let nextColX = PAD_X + (maxMissionCol + 1) * (NODE_W + COL_GAP);
  let nextColIdx = maxMissionCol + 1;

  // Parallel race visual group + synthesis sink node
  if (scope.isParallelRace) {
    const raceNodes = nodes.filter((n) => n.kind === 'mission');
    if (raceNodes.length >= 2) {
      const minX = Math.min(...raceNodes.map((n) => n.x)) - 16;
      const minY = Math.min(...raceNodes.map((n) => n.y)) - 30;
      const maxX = Math.max(...raceNodes.map((n) => n.x + n.width)) + 16;
      const maxY = Math.max(...raceNodes.map((n) => n.y + n.height)) + 16;
      groups.push({
        id: `group:${scope.id}`,
        label: `并行赛马 · ${raceNodes.length} 路`,
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY,
      });

      const synthTone: CanvasNodeTone =
        scope.runningCount > 0
          ? 'running'
          : scope.completedCount === scope.totalCount
            ? 'ok'
            : scope.failedCount > 0
              ? 'warn'
              : 'idle';
      const synthNode: CanvasGraphNode = {
        id: `synthesis:${scope.id}`,
        kind: 'synthesis',
        title: '汇总给 Super Agent',
        subtitle:
          scope.completedCount === scope.totalCount
            ? '全部赛马已完赛 · 点击一键对比引用'
            : `已完成 ${scope.completedCount}/${scope.totalCount} 路`,
        ownerName: '聚合出口',
        engineLabel: 'L2',
        tone: synthTone,
        statusLabel: `${scope.completedCount}/${scope.totalCount}`,
        column: nextColIdx,
        x: nextColX,
        y: topPad + (totalH - SYNTH_H) / 2,
        width: SYNTH_W,
        height: SYNTH_H,
      };
      nodes.push(synthNode);
      nodeById.set(synthNode.id, synthNode);
      for (const rn of raceNodes) {
        const { path, midX, midY } = buildBezierPath(
          rn.x + rn.width,
          rn.y + rn.height / 2,
          synthNode.x,
          synthNode.y + synthNode.height / 2,
        );
        edges.push({
          id: `edge:${rn.id}->${synthNode.id}`,
          from: rn.id,
          to: synthNode.id,
          tone: rn.tone,
          animated: rn.tone === 'running',
          dashed: rn.tone !== 'ok',
          removable: false,
          path,
          midX,
          midY,
        });
      }
      nextColX += SYNTH_W + COL_GAP;
      nextColIdx += 1;
    }
  }

  // Expanded L0 Worker nodes (progressive disclosure)
  if (expandedWorkers.length > 0) {
    const colH = expandedWorkers.length * SUB_NODE_H + Math.max(0, expandedWorkers.length - 1) * ROW_GAP;
    const startY = topPad + (totalH - colH) / 2;
    expandedWorkers.forEach(({ entry, worker }, idx) => {
      const wId = `worker:${worker.id}`;
      const tone = workerTone(worker.status);
      const wNode: CanvasGraphNode = {
        id: wId,
        kind: 'worker',
        title: worker.title || worker.roleName,
        subtitle: stripMarkdownSummary(worker.handoff?.summary || worker.mandate.goal || worker.roleName),
        ownerName: worker.roleName,
        engineLabel: shortEngineBadge(worker.engine),
        tone,
        statusLabel: workerStatusLabel(worker.status),
        column: nextColIdx,
        x: nextColX,
        y: startY + idx * (SUB_NODE_H + ROW_GAP),
        width: SUB_NODE_W,
        height: SUB_NODE_H,
        assistantId: entry.owner?.id ?? worker.leadAssistantId,
        assistant: entry.owner,
        mission: entry.mission,
        worker,
      };
      nodes.push(wNode);
      nodeById.set(wId, wNode);
      const parentNode = nodeById.get(`mission:${entry.mission.id}`);
      if (parentNode) {
        const { path, midX, midY } = buildBezierPath(
          parentNode.x + parentNode.width,
          parentNode.y + parentNode.height / 2,
          wNode.x,
          wNode.y + wNode.height / 2,
        );
        edges.push({
          id: `edge:${parentNode.id}->${wId}`,
          from: parentNode.id,
          to: wId,
          tone,
          animated: tone === 'running',
          dashed: false,
          removable: false,
          path,
          midX,
          midY,
        });
      }
    });
    nextColX += SUB_NODE_W + COL_GAP;
    nextColIdx += 1;
  }

  // Pending approval gate nodes
  if (allApprovals.length > 0) {
    const colH = allApprovals.length * SUB_NODE_H + Math.max(0, allApprovals.length - 1) * ROW_GAP;
    const startY = topPad + (totalH - colH) / 2;
    allApprovals.forEach(({ entry, approval }, idx) => {
      const aId = `approval:${approval.id}`;
      const aNode: CanvasGraphNode = {
        id: aId,
        kind: 'approval',
        title: approval.title,
        subtitle: approval.diffStats || stripMarkdownSummary(approval.summary || '等待拍板确认'),
        ownerName: entry.owner?.displayLabel ?? approval.leadAssistantId,
        engineLabel: approval.kind === 'merge_worktree' ? '分支合并' : '交付确认',
        tone: 'warn',
        statusLabel: '待拍板',
        column: nextColIdx,
        x: nextColX,
        y: startY + idx * (SUB_NODE_H + ROW_GAP),
        width: SUB_NODE_W,
        height: SUB_NODE_H,
        assistantId: entry.owner?.id ?? approval.leadAssistantId,
        assistant: entry.owner,
        mission: entry.mission,
        approval,
      };
      nodes.push(aNode);
      nodeById.set(aId, aNode);
      const workerParent = approval.workerId ? nodeById.get(`worker:${approval.workerId}`) : undefined;
      const parentNode = workerParent ?? nodeById.get(`mission:${entry.mission.id}`);
      if (parentNode) {
        const { path, midX, midY } = buildBezierPath(
          parentNode.x + parentNode.width,
          parentNode.y + parentNode.height / 2,
          aNode.x,
          aNode.y + aNode.height / 2,
        );
        edges.push({
          id: `edge:${parentNode.id}->${aId}`,
          from: parentNode.id,
          to: aId,
          tone: 'warn',
          animated: true,
          dashed: false,
          removable: false,
          path,
          midX,
          midY,
        });
      }
    });
  }

  const maxRight = Math.max(
    ...nodes.map((n) => n.x + n.width),
    ...groups.map((g) => g.x + g.width),
    420,
  );
  const maxBottom = Math.max(
    ...nodes.map((n) => n.y + n.height),
    ...groups.map((g) => g.y + g.height),
    220,
  );

  return {
    nodes,
    edges,
    groups,
    width: maxRight + PAD_X,
    height: maxBottom + PAD_Y,
  };
}

/**
 * Applies user-dragged node coordinates on top of the auto-laid-out graph and
 * recomputes cubic bezier edge geometry in real time.
 */
export function applyNodePositionOverrides(
  layout: CanvasGraphLayout,
  overrides?: Readonly<Record<string, { x: number; y: number }>>,
): CanvasGraphLayout {
  if (!overrides || Object.keys(overrides).length === 0) {
    return layout;
  }

  let hasAnyOverride = false;
  const nodes = layout.nodes.map((node) => {
    const pos = overrides[node.id];
    if (!pos) return node;
    hasAnyOverride = true;
    return { ...node, x: pos.x, y: pos.y };
  });

  if (!hasAnyOverride) {
    return layout;
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const edges = layout.edges.map((edge) => {
    const fromNode = nodeById.get(edge.from);
    const toNode = nodeById.get(edge.to);
    if (!fromNode || !toNode) return edge;
    const { path, midX, midY } = buildBezierPath(
      fromNode.x + fromNode.width,
      fromNode.y + fromNode.height / 2,
      toNode.x,
      toNode.y + toNode.height / 2,
    );
    return { ...edge, path, midX, midY };
  });

  const maxRight = Math.max(...nodes.map((n) => n.x + n.width), 420);
  const maxBottom = Math.max(...nodes.map((n) => n.y + n.height), 220);

  return {
    nodes,
    edges,
    // Hide static auto-layout parallel bounding boxes once user freely repositions nodes
    groups: [],
    width: Math.max(layout.width, maxRight + PAD_X),
    height: Math.max(layout.height, maxBottom + PAD_Y),
  };
}

/**
 * Finds the closest removable draft edge to a stage point by sampling each cubic bezier curve.
 */
export function findNearestSpliceEdge(
  edges: CanvasGraphEdge[],
  nodes: CanvasGraphNode[],
  stageX: number,
  stageY: number,
  maxDistance = 26,
): CanvasGraphEdge | null {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  let bestEdge: CanvasGraphEdge | null = null;
  let bestDist = maxDistance;

  for (const edge of edges) {
    if (!edge.removable || !edge.fromStepId || !edge.toStepId) continue;
    const fromNode = nodeById.get(edge.from);
    const toNode = nodeById.get(edge.to);
    if (!fromNode || !toNode) continue;

    const x0 = fromNode.x + fromNode.width;
    const y0 = fromNode.y + fromNode.height / 2;
    const x3 = toNode.x;
    const y3 = toNode.y + toNode.height / 2;
    const dx = Math.max(44, Math.abs(x3 - x0) * 0.48);
    const x1 = x0 + dx;
    const y1 = y0;
    const x2 = x3 - dx;
    const y2 = y3;

    // Sample 14 interior points along the bezier (avoid endpoints so dropping on a node wins)
    for (let i = 2; i <= 14; i++) {
      const t = i / 16;
      const mt = 1 - t;
      const px = mt * mt * mt * x0 + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x3;
      const py = mt * mt * mt * y0 + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y3;
      const dist = Math.hypot(stageX - px, stageY - py);
      if (dist < bestDist) {
        bestDist = dist;
        bestEdge = edge;
      }
    }
  }

  return bestEdge;
}

/**
 * Inserts `newStep` inline between `fromStepId` and `toStepId`:
 * `fromStepId -> toStepId` becomes `fromStepId -> newStep -> toStepId`.
 */
export function spliceDraftStepOnEdge(
  steps: WorkflowDraftStep[],
  fromStepId: string,
  toStepId: string,
  newStep: WorkflowDraftStep,
): WorkflowDraftStep[] {
  const stepWithDep: WorkflowDraftStep = {
    ...newStep,
    dependsOnStepIds: [fromStepId],
  };
  return [
    ...steps.map((s) => {
      if (s.id !== toStepId) return s;
      const filtered = (s.dependsOnStepIds ?? []).filter((d) => d !== fromStepId && d !== stepWithDep.id);
      return {
        ...s,
        dependsOnStepIds: [...filtered, stepWithDep.id],
      };
    }),
    stepWithDep,
  ];
}
