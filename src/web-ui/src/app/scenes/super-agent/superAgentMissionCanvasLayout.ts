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

export interface CanvasNodeBadge {
  kind: 'scope' | 'verify' | 'review' | 'round' | 'frozen';
  state: 'frozen' | 'scoped' | 'scopePassed' | 'violation' | 'pending' | 'passed' | 'failed'
    | 'checking' | 'review' | 'limit' | 'blocked' | 'round';
  current?: number;
  limit?: number;
  tone: CanvasNodeTone;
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
  statusLabel?: string;
  readonly?: boolean;
  badges?: CanvasNodeBadge[];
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
  /** 'dependency' = forward flow; 'reject_loop' = back-arrow from reviewer/gate to upstream. */
  kind?: 'dependency' | 'reject_loop';
  sendBackLimit?: number;
  sendBackCount?: number;
  path: string;
  midX: number;
  midY: number;
}

export interface CanvasRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasGroupBox extends CanvasRect {
  id: string;
  label: string;
  memberIds: string[];
}

export interface CanvasGraphLayout {
  nodes: CanvasGraphNode[];
  edges: CanvasGraphEdge[];
  groups: CanvasGroupBox[];
}

export interface CanvasPoint { x: number; y: number }
export interface CanvasCamera extends CanvasPoint { zoom: number }

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 2.5;
export const HOME_CAMERA: CanvasCamera = { x: 0, y: 0, zoom: 1 };

export function viewportToWorld(camera: CanvasCamera, point: CanvasPoint): CanvasPoint {
  return { x: (point.x - camera.x) / camera.zoom, y: (point.y - camera.y) / camera.zoom };
}

export function zoomCanvasAt(camera: CanvasCamera, anchor: CanvasPoint, requested: number): CanvasCamera {
  // A fit-only overview may be smaller than the interactive zoom range. Scrolling
  // out there must not unexpectedly zoom *in*; zooming in returns to manual zoom.
  if (camera.zoom < MIN_ZOOM && requested <= camera.zoom) return camera;
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, requested));
  if (zoom === camera.zoom) return camera;
  const world = viewportToWorld(camera, anchor);
  return { x: anchor.x - world.x * zoom, y: anchor.y - world.y * zoom, zoom };
}

export function canvasBounds(rects: readonly CanvasRect[]): CanvasRect {
  if (!rects.length) return { x: 0, y: 0, width: 0, height: 0 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function fitCanvasView(rects: readonly CanvasRect[], width: number, height: number): CanvasCamera {
  if (!rects.length || width <= 0 || height <= 0) return HOME_CAMERA;
  const bounds = canvasBounds(rects);
  const padX = Math.min(48, width * 0.1);
  const padTop = Math.min(32, height * 0.1);
  const padBottom = Math.min(80, height * 0.2); // reserve space for the camera/team dock
  const availH = height - padTop - padBottom;
  // Don't round or impose the manual 25% floor: even a very sparse graph must fit.
  const zoom = Math.min(1, (width - 2 * padX) / bounds.width, availH / bounds.height);
  return {
    x: width / 2 - (bounds.x + bounds.width / 2) * zoom,
    y: padTop + availH / 2 - (bounds.y + bounds.height / 2) * zoom,
    zoom,
  };
}

export function canvasGrid(camera: CanvasCamera) {
  // At low/high zoom show every other grid line (or subdivide). All tiers share
  // the same world origin. Account for the dot being at the CSS tile's center.
  const base = 22 * camera.zoom;
  const size = base * 2 ** Math.ceil(Math.log2(14 / base));
  const phase = (pan: number) => ((pan % size - size / 2) % size + size) % size;
  return { size, x: phase(camera.x), y: phase(camera.y) };
}

export function parallelGroupFrame(members: readonly CanvasRect[]): CanvasRect {
  const b = canvasBounds(members);
  return { x: b.x - 16, y: b.y - 30, width: b.width + 32, height: b.height + 46 };
}

function parallelGroup(id: string, label: string, members: CanvasGraphNode[]): CanvasGroupBox {
  return { id, label, memberIds: members.map((n) => n.id), ...parallelGroupFrame(members) };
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

function bezierHandle(x1: number, x2: number) {
  return Math.max(44, Math.abs(x2 - x1) * 0.48);
}

export function buildBezierPath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): { path: string; midX: number; midY: number } {
  const dx = bezierHandle(x1, x2);
  const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  return {
    path,
    midX: (x1 + x2) / 2,
    midY: (y1 + y2) / 2,
  };
}

/**
 * Back-arrow (reject loop) geometry: leaves the source node's bottom edge,
 * dips below both nodes, and re-enters the target's bottom edge — visually
 * separate from forward dependency curves that run along the right side.
 */
export function buildBackArrowPath(
  fromNode: Pick<CanvasGraphNode, 'x' | 'y' | 'width' | 'height'>,
  toNode: Pick<CanvasGraphNode, 'x' | 'y' | 'width' | 'height'>,
): { path: string; midX: number; midY: number } {
  const x1 = fromNode.x + fromNode.width / 2;
  const y1 = fromNode.y + fromNode.height;
  const x2 = toNode.x + toNode.width / 2;
  const y2 = toNode.y + toNode.height;
  const dip = Math.max(34, Math.min(72, Math.abs(x2 - x1) * 0.22 + 30));
  const path = `M ${x1} ${y1} C ${x1} ${y1 + dip}, ${x2} ${y2 + dip}, ${x2} ${y2}`;
  return { path, midX: (x1 + x2) / 2, midY: Math.max(y1, y2) + dip * 0.82 };
}

function draftStepBadges(step: WorkflowDraftStep, draft: WorkflowDraftRecord): CanvasNodeBadge[] {
  const badges: CanvasNodeBadge[] = [];
  if (draft.status === 'frozen') badges.push({ kind: 'frozen', state: 'frozen', tone: 'warn' });
  if ((step.allowedPaths?.length ?? 0) > 0 || (step.forbiddenPaths?.length ?? 0) > 0) {
    badges.push({ kind: 'scope', state: 'scoped', tone: 'idle' });
  }
  if (step.verifySpec && step.verifySpec.checkCommands.length > 0) {
    badges.push({ kind: 'verify', state: 'pending', tone: 'idle' });
  }
  if (step.reviewOfStepId) badges.push({ kind: 'review', state: 'review', tone: 'idle' });
  if (step.sendBackLimit !== undefined) {
    badges.push({ kind: 'round', state: 'limit', limit: step.sendBackLimit, tone: 'warn' });
  }
  return badges;
}

function missionBadges(mission: MissionRecord): CanvasNodeBadge[] {
  const badges: CanvasNodeBadge[] = [];
  if (mission.scopeAudit && !mission.scopeAudit.passed) {
    badges.push({ kind: 'scope', state: 'violation', current: mission.scopeAudit.violations.length, tone: 'danger' });
  } else if (mission.scopeAudit) {
    badges.push({ kind: 'scope', state: 'scopePassed', tone: 'ok' });
  }
  if (mission.verifySpec && mission.verifySpec.checkCommands.length > 0) {
    if (mission.lastVerifyEvidence) {
      badges.push(mission.lastVerifyEvidence.passed
        ? { kind: 'verify', state: 'passed', tone: 'ok' }
        : {
          kind: 'verify',
          state: 'failed', current: mission.verifyRoundsUsed ?? mission.lastVerifyEvidence.round,
          limit: mission.verifySpec.maxRepairRounds ?? 2,
          tone: 'danger',
        });
    } else if ((mission.verifyRoundsUsed ?? 0) > 0) {
      badges.push({
        kind: 'verify',
        state: 'checking', current: mission.verifyRoundsUsed, limit: mission.verifySpec.maxRepairRounds ?? 2,
        tone: 'warn',
      });
    } else {
      badges.push({ kind: 'verify', state: 'pending', tone: 'idle' });
    }
  }
  if (mission.reviewOfMissionId) badges.push({ kind: 'review', state: 'review', tone: 'idle' });
  const circuitBroken = mission.sendBackLimit !== undefined
    && (mission.sendBackCount ?? 0) >= mission.sendBackLimit
    && mission.sendBackLimit > 0;
  if (circuitBroken) {
    badges.push({ kind: 'round', state: 'blocked', tone: 'danger' });
  } else if (mission.workflowRound !== undefined || mission.maxRounds !== undefined) {
    badges.push({
      kind: 'round',
      state: 'round', current: mission.workflowRound ?? 1, limit: mission.maxRounds,
      tone: 'warn',
    });
  }
  return badges;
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

  // 1. Draft scopes (newest updated first); frozen plans stay editable-scoped
  // until launched, so they keep a canvas scope with editing locked.
  const activeDrafts = workflowDrafts
    .filter((d) => d.status === 'draft' || d.status === 'frozen')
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
  for (const [, list] of grouped.entries()) {
    // Deterministic order: the overview orders rows by activity, so sorting by
    // createdAt (ties broken by id) keeps the component's shape stable across
    // background refreshes regardless of where its missions happen to sit.
    list.sort((a, b) => Date.parse(a.mission.createdAt || '0') - Date.parse(b.mission.createdAt || '0')
      || a.mission.id.localeCompare(b.mission.id));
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

    // Anchor the identity on the earliest-created member instead of the
    // union-find root (which follows overview order) or the workflow id (which
    // appears only once a downstream relay joins). Both used to swap the scope
    // id behind the user's back and drop hand-dragged node coordinates.
    const anchorId = list[0].mission.id;
    liveScopes.push({
      id: `mission:${anchorId}`,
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
    return { nodes: [], edges: [], groups: [] };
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
        readonly: Boolean(step.readonly),
        badges: draftStepBadges(step, draft),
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
        kind: 'dependency',
        path,
        midX,
        midY,
      });
    }
  }

  // Reject-loop back-arrows: reviewer/gate step -> upstream onRejectStepId.
  for (const step of steps) {
    if (!step.onRejectStepId) continue;
    const fromNode = nodeById.get(`draft:${step.id}`);
    const toNode = nodeById.get(`draft:${step.onRejectStepId}`);
    if (!fromNode || !toNode || fromNode === toNode) continue;
    const { path, midX, midY } = buildBackArrowPath(fromNode, toNode);
    edges.push({
      id: `draft-reject:${step.id}->${step.onRejectStepId}`,
      from: fromNode.id,
      to: toNode.id,
      fromStepId: step.id,
      toStepId: step.onRejectStepId,
      tone: 'warn',
      animated: false,
      dashed: true,
      removable: false,
      kind: 'reject_loop',
      sendBackLimit: step.sendBackLimit,
      path,
      midX,
      midY,
    });
  }

  const groups: CanvasGroupBox[] = [];
  if (steps.length >= 2 && edges.length === 0) {
    groups.push(parallelGroup('draft-parallel-group', `并行草案 · ${steps.length} 路并发`, nodes));
  }

  return { nodes, edges, groups };
}

function layoutLiveGraph(
  scope: CanvasScope,
  expandedWorkerMissionIds?: ReadonlySet<string>,
): CanvasGraphLayout {
  const entries = scope.entries;
  if (entries.length === 0) {
    return { nodes: [], edges: [], groups: [] };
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
        badges: missionBadges(entry.mission),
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
        kind: 'dependency',
        path,
        midX,
        midY,
      });
    }
  }

  // Reject-loop back-arrows: reviewer/gate mission -> upstream onRejectMissionId.
  for (const entry of entries) {
    const targetId = entry.mission.onRejectMissionId;
    if (!targetId) continue;
    const fromNode = nodeById.get(`mission:${entry.mission.id}`);
    const toNode = nodeById.get(`mission:${targetId}`);
    if (!fromNode || !toNode || fromNode === toNode) continue;
    const { path, midX, midY } = buildBackArrowPath(fromNode, toNode);
    edges.push({
      id: `reject:${entry.mission.id}->${targetId}`,
      from: fromNode.id,
      to: toNode.id,
      tone: 'warn',
      animated: false,
      dashed: true,
      removable: false,
      kind: 'reject_loop',
      sendBackLimit: entry.mission.sendBackLimit,
      sendBackCount: entry.mission.sendBackCount ?? 0,
      path,
      midX,
      midY,
    });
  }

  let nextColX = PAD_X + (maxMissionCol + 1) * (NODE_W + COL_GAP);
  let nextColIdx = maxMissionCol + 1;

  // Parallel race visual group + synthesis sink node
  if (scope.isParallelRace) {
    const raceNodes = nodes.filter((n) => n.kind === 'mission');
    if (raceNodes.length >= 2) {
      groups.push(parallelGroup(`group:${scope.id}`, `并行赛马 · ${raceNodes.length} 路`, raceNodes));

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

  return { nodes, edges, groups };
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
    if (edge.kind === 'reject_loop') {
      const { path, midX, midY } = buildBackArrowPath(fromNode, toNode);
      return { ...edge, path, midX, midY };
    }
    const { path, midX, midY } = buildBezierPath(
      fromNode.x + fromNode.width,
      fromNode.y + fromNode.height / 2,
      toNode.x,
      toNode.y + toNode.height / 2,
    );
    return { ...edge, path, midX, midY };
  });

  const groups = layout.groups.map((group) => ({
    ...group,
    ...parallelGroupFrame(group.memberIds.map((id) => nodeById.get(id)!)),
  }));
  return { nodes, edges, groups };
}

function segmentDistance(p: CanvasPoint, a: CanvasPoint, d: CanvasPoint) {
  const dx = d.x - a.x, dy = d.y - a.y;
  const length2 = dx * dx + dy * dy;
  const t = length2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function halfway(a: CanvasPoint, b: CanvasPoint): CanvasPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

// Fixed sample points leave large dead zones on long edges. Prune by the
// control hull and flatten only nearby segments to sub-pixel screen tolerance.
function bezierHitDistance(
  p: CanvasPoint, a: CanvasPoint, b: CanvasPoint, c: CanvasPoint, d: CanvasPoint,
  limit: number, tolerance: number,
): number {
  if (p.x < Math.min(a.x, b.x, c.x, d.x) - limit || p.x > Math.max(a.x, b.x, c.x, d.x) + limit
    || p.y < Math.min(a.y, b.y, c.y, d.y) - limit || p.y > Math.max(a.y, b.y, c.y, d.y) + limit) {
    return limit;
  }
  if (segmentDistance(b, a, d) <= tolerance && segmentDistance(c, a, d) <= tolerance) {
    return Math.min(limit, segmentDistance(p, a, d));
  }
  const ab = halfway(a, b), bc = halfway(b, c), cd = halfway(c, d);
  const abc = halfway(ab, bc), bcd = halfway(bc, cd);
  const mid = halfway(abc, bcd);
  const left = bezierHitDistance(p, a, ab, abc, mid, limit, tolerance);
  return bezierHitDistance(p, mid, bcd, cd, d, left, tolerance);
}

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

    const a = { x: fromNode.x + fromNode.width, y: fromNode.y + fromNode.height / 2 };
    const d = { x: toNode.x, y: toNode.y + toNode.height / 2 };
    const dx = bezierHandle(a.x, d.x);
    const distance = bezierHitDistance(
      { x: stageX, y: stageY }, a, { x: a.x + dx, y: a.y }, { x: d.x - dx, y: d.y }, d,
      bestDist, maxDistance / 64,
    );
    if (distance < bestDist) {
      bestDist = distance;
      bestEdge = edge;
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
