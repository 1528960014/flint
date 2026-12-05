import type {
  ApprovalItem,
  DelegationRecord,
  MissionRecord,
  SuperAgentOverview,
  WorkerRunRecord,
} from '@/core/super-agent';
import {
  deriveMissionEffectiveStatus,
  humanizeMissionSummary,
  isActiveDelegationStatus,
  isActiveWorkerStatus,
  matchesAssistantId,
  shortEngineBadge,
  type AssistantViewItem,
} from './superAgentViewModel';

export type WorkflowNodeKind = 'chief' | 'assistant' | 'mission' | 'worker' | 'approval';

export type WorkflowNodeTone = 'running' | 'warn' | 'ok' | 'danger' | 'idle';

export interface WorkflowGraphNode {
  id: string;
  kind: WorkflowNodeKind;
  title: string;
  subtitle: string;
  badge: string;
  tone: WorkflowNodeTone;
  column: number;
  x: number;
  y: number;
  width: number;
  height: number;
  assistantId?: string;
  assistant?: AssistantViewItem;
  mission?: MissionRecord;
  delegation?: DelegationRecord;
  worker?: WorkerRunRecord;
  approval?: ApprovalItem;
  artifactCount?: number;
}

export interface WorkflowGraphEdge {
  id: string;
  from: string;
  to: string;
  tone: WorkflowNodeTone;
  animated: boolean;
  path: string;
}

export interface WorkflowGraphLayout {
  nodes: WorkflowGraphNode[];
  edges: WorkflowGraphEdge[];
  width: number;
  height: number;
  stats: {
    running: number;
    pendingApprovals: number;
    completed: number;
    failed: number;
  };
}

export type WorkflowFilterMode = 'all' | 'active' | 'approval';

const CHIEF_W = 196;
const CHIEF_H = 84;
const MISSION_W = 236;
const MISSION_H = 92;
const WORKER_W = 220;
const WORKER_H = 86;
const APPROVAL_W = 216;
const APPROVAL_H = 84;

const COL_GAP = 68;
const ROW_GAP = 22;
const PAD_X = 28;
const PAD_Y = 28;

function missionTone(status: MissionRecord['status']): WorkflowNodeTone {
  switch (status) {
    case 'running':
      return 'running';
    case 'needs_approval':
    case 'interrupted':
      return 'warn';
    case 'completed':
      return 'ok';
    case 'failed':
      return 'danger';
    default:
      return 'idle';
  }
}

function workerTone(status: WorkerRunRecord['status']): WorkflowNodeTone {
  if (isActiveWorkerStatus(status)) return 'running';
  if (status === 'ready_for_approval' || status === 'interrupted') return 'warn';
  if (status === 'completed' || status === 'merged') return 'ok';
  if (status === 'failed' || status === 'stopped') return 'danger';
  return 'idle';
}

function buildCubicEdgePath(from: WorkflowGraphNode, to: WorkflowGraphNode): string {
  const x1 = from.x + from.width;
  const y1 = from.y + from.height / 2;
  const x2 = to.x;
  const y2 = to.y + to.height / 2;
  const dx = Math.max(36, (x2 - x1) * 0.5);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

export interface BuildWorkflowGraphParams {
  chiefDisplayName: string;
  chiefEngineBadge: string;
  overview: SuperAgentOverview | null;
  assistants: AssistantViewItem[];
  assistantLookup: AssistantViewItem[];
  hiddenMissionIds?: string[];
  filterMode?: WorkflowFilterMode;
  filterAssistantId?: string | null;
  artifactCountByMission?: ReadonlyMap<string, number>;
}

/**
 * Projects live Super-Agent state (L2 Chief -> L1 Missions/Assistants -> L0 Workers -> Approval Gates)
 * into a deterministic layered DAG layout ready for SVG+HTML rendering.
 */
export function buildWorkflowGraph({
  chiefDisplayName,
  chiefEngineBadge,
  overview,
  assistants,
  assistantLookup,
  hiddenMissionIds = [],
  filterMode = 'all',
  filterAssistantId = null,
  artifactCountByMission,
}: BuildWorkflowGraphParams): WorkflowGraphLayout {
  const hiddenSet = new Set(hiddenMissionIds);
  const missions = overview?.missions ?? [];
  const workers = (overview?.workers ?? []).filter((w) => !w.supersededBy);
  const delegations = overview?.delegations ?? [];
  const approvals = (overview?.pendingApprovals ?? []).filter(
    (a) => a.status === 'pending' || a.status === 'applying' || a.status === 'needs_review',
  );

  const delegationByMission = new Map<string, DelegationRecord>(
    delegations.map((d) => [d.missionId, d]),
  );

  const findAssistant = (candidateId: string): AssistantViewItem | undefined =>
    assistantLookup.find((a) => matchesAssistantId(candidateId, a));

  let runningCount = 0;
  let completedCount = 0;
  let failedCount = 0;

  const enrichedMissions = missions
    .map((mission) => {
      const delegation = delegationByMission.get(mission.id);
      const effectiveStatus = deriveMissionEffectiveStatus(mission, workers, delegation, approvals);
      const owner = findAssistant(mission.leadAssistantId);
      const missionWorkers = workers.filter((w) => w.missionId === mission.id);
      const missionApprovals = approvals.filter((a) => a.missionId === mission.id);
      const isTerminalHidden =
        hiddenSet.has(mission.id)
        && (effectiveStatus === 'failed' || effectiveStatus === 'cancelled' || effectiveStatus === 'completed');

      if (!isTerminalHidden) {
        if (effectiveStatus === 'running') runningCount += 1;
        else if (effectiveStatus === 'completed') completedCount += 1;
        else if (effectiveStatus === 'failed' || effectiveStatus === 'cancelled') failedCount += 1;
      }

      return {
        mission,
        delegation,
        effectiveStatus,
        owner,
        missionWorkers,
        missionApprovals,
        isTerminalHidden,
      };
    })
    .filter((entry) => !entry.isTerminalHidden)
    .filter((entry) => {
      if (filterAssistantId) {
        const ownerId = entry.owner?.id ?? entry.mission.leadAssistantId;
        if (ownerId !== filterAssistantId && entry.mission.leadAssistantId !== filterAssistantId) {
          return false;
        }
      }
      if (filterMode === 'active') {
        return entry.effectiveStatus === 'running' || entry.effectiveStatus === 'needs_approval' || entry.effectiveStatus === 'interrupted';
      }
      if (filterMode === 'approval') {
        return entry.effectiveStatus === 'needs_approval' || entry.missionApprovals.length > 0;
      }
      return true;
    })
    .sort((a, b) => {
      // Keep running and needs_approval at the top, then newest updatedAt
      const rank = (s: MissionRecord['status']) =>
        s === 'running' ? 0 : s === 'needs_approval' || s === 'interrupted' ? 1 : s === 'completed' ? 2 : 3;
      const diff = rank(a.effectiveStatus) - rank(b.effectiveStatus);
      if (diff !== 0) return diff;
      return Date.parse(b.mission.updatedAt || '0') - Date.parse(a.mission.updatedAt || '0');
    })
    .slice(0, 16);

  const nodes: WorkflowGraphNode[] = [];
  const rawEdges: Array<{ from: string; to: string; tone: WorkflowNodeTone; animated: boolean }> = [];

  const chiefNodeId = 'chief:root';
  const chiefTone: WorkflowNodeTone =
    runningCount > 0 ? 'running' : approvals.length > 0 ? 'warn' : 'ok';

  // Build rows: either mission branches, or live team topology when no missions match
  interface BranchSpec {
    branchHeight: number;
    place: (startY: number) => void;
  }

  const branches: BranchSpec[] = [];

  if (enrichedMissions.length === 0) {
    const visibleAssistants = filterAssistantId
      ? assistants.filter((a) => a.id === filterAssistantId)
      : assistants;

    for (const assistant of visibleAssistants) {
      branches.push({
        branchHeight: MISSION_H,
        place: (startY) => {
          const id = `assistant:${assistant.id}`;
          const tone: WorkflowNodeTone =
            assistant.status === 'running' ? 'running' : assistant.status === 'warn' ? 'warn' : 'idle';
          nodes.push({
            id,
            kind: 'assistant',
            title: assistant.displayLabel,
            subtitle: assistant.specialty || '待命中 · 点击直接派发或连线',
            badge: assistant.engineLabel,
            tone,
            column: 1,
            x: PAD_X + CHIEF_W + COL_GAP,
            y: startY,
            width: MISSION_W,
            height: MISSION_H,
            assistantId: assistant.id,
            assistant,
          });
          rawEdges.push({
            from: chiefNodeId,
            to: id,
            tone,
            animated: tone === 'running',
          });
        },
      });
    }
  } else {
    // Compute mission-level DAG depth for cross-assistant chaining (`dependsOnMissionIds`)
    const missionEntryById = new Map(enrichedMissions.map((e) => [e.mission.id, e]));
    const missionDepthMemo = new Map<string, number>();
    const resolveMissionDepth = (missionId: string, visiting = new Set<string>()): number => {
      if (missionDepthMemo.has(missionId)) return missionDepthMemo.get(missionId)!;
      if (visiting.has(missionId)) return 0;
      visiting.add(missionId);
      const entry = missionEntryById.get(missionId);
      if (!entry) return 0;
      const validDeps = (entry.mission.dependsOnMissionIds ?? []).filter((dep) =>
        missionEntryById.has(dep),
      );
      const depth = validDeps.length > 0
        ? Math.max(...validDeps.map((dep) => resolveMissionDepth(dep, visiting) + 1))
        : 0;
      missionDepthMemo.set(missionId, depth);
      return depth;
    };

    // Group missions into connected workflow chains so chained missions share a clean horizontal lane
    const chainRootOf = (missionId: string, visiting = new Set<string>()): string => {
      if (visiting.has(missionId)) return missionId;
      visiting.add(missionId);
      const entry = missionEntryById.get(missionId);
      const firstDep = (entry?.mission.dependsOnMissionIds ?? []).find((dep) =>
        missionEntryById.has(dep),
      );
      return firstDep ? chainRootOf(firstDep, visiting) : missionId;
    };

    const chainGroups = new Map<string, typeof enrichedMissions>();
    for (const entry of enrichedMissions) {
      const rootId = chainRootOf(entry.mission.id);
      const group = chainGroups.get(rootId) ?? [];
      group.push(entry);
      chainGroups.set(rootId, group);
    }

    for (const group of chainGroups.values()) {
      // Organize missions inside this chain by missionDepth column
      const missionsByCol = new Map<number, typeof enrichedMissions>();
      let maxMissionCol = 0;
      for (const entry of group) {
        const depth = resolveMissionDepth(entry.mission.id);
        maxMissionCol = Math.max(maxMissionCol, depth);
        const list = missionsByCol.get(depth) ?? [];
        list.push(entry);
        missionsByCol.set(depth, list);
      }

      // If single unchained mission, lay out mission + workers + approvals horizontally;
      // if chained missions, lay out mission columns first, then workers/approvals of terminal missions downstream.
      const totalWorkersInGroup = group.flatMap((g) => g.missionWorkers);
      const totalApprovalsInGroup = group.flatMap((g) => g.missionApprovals);

      const workerColsByMission = new Map<string, Map<number, WorkerRunRecord[]>>();
      let maxWorkerColOffset = -1;
      for (const entry of group) {
        const workerById = new Map(entry.missionWorkers.map((w) => [w.id, w]));
        const depthMemo = new Map<string, number>();
        const resolveWDepth = (workerId: string, visiting = new Set<string>()): number => {
          if (depthMemo.has(workerId)) return depthMemo.get(workerId)!;
          if (visiting.has(workerId)) return 0;
          visiting.add(workerId);
          const w = workerById.get(workerId);
          if (!w) return 0;
          const depDepths = (w.dependsOn ?? [])
            .filter((dep) => workerById.has(dep))
            .map((dep) => resolveWDepth(dep, visiting) + 1);
          const d = depDepths.length > 0 ? Math.max(...depDepths) : Math.max(0, w.layer ?? 0);
          depthMemo.set(workerId, d);
          return d;
        };
        const wCols = new Map<number, WorkerRunRecord[]>();
        for (const w of entry.missionWorkers) {
          const d = resolveWDepth(w.id);
          maxWorkerColOffset = Math.max(maxWorkerColOffset, d);
          const list = wCols.get(d) ?? [];
          list.push(w);
          wCols.set(d, list);
        }
        workerColsByMission.set(entry.mission.id, wCols);
      }

      const maxMissionStack = Math.max(
        1,
        ...Array.from(missionsByCol.values()).map((arr) => arr.length),
      );
      const maxWorkerStack = Math.max(
        1,
        totalWorkersInGroup.length > 0
          ? Math.max(
              ...Array.from(workerColsByMission.values()).flatMap((m) =>
                Array.from(m.values()).map((arr) => arr.length),
              ),
              1,
            )
          : 1,
        totalApprovalsInGroup.length,
      );

      const missionsBlockH = maxMissionStack * MISSION_H + Math.max(0, maxMissionStack - 1) * ROW_GAP;
      const workersBlockH = maxWorkerStack * WORKER_H + Math.max(0, maxWorkerStack - 1) * ROW_GAP;
      const branchHeight = Math.max(missionsBlockH, workersBlockH);

      branches.push({
        branchHeight,
        place: (startY) => {
          const baseMissionX = PAD_X + CHIEF_W + COL_GAP;

          for (const [mColIdx, colEntries] of missionsByCol.entries()) {
            const colH = colEntries.length * MISSION_H + Math.max(0, colEntries.length - 1) * ROW_GAP;
            const colStartY = startY + (branchHeight - colH) / 2;
            const colX = baseMissionX + mColIdx * (MISSION_W + COL_GAP);

            colEntries.forEach((entry, idx) => {
              const { mission, delegation, effectiveStatus, owner } = entry;
              const mId = `mission:${mission.id}`;
              const mTone = missionTone(effectiveStatus);
              const summary = humanizeMissionSummary(mission, workers, delegation);

              nodes.push({
                id: mId,
                kind: 'mission',
                title: mission.title,
                subtitle: summary,
                badge:
                  effectiveStatus === 'planned'
                    ? `${owner?.displayLabel ?? mission.leadAssistantId} · 待接力`
                    : owner?.displayLabel ?? mission.leadAssistantId,
                tone: mTone,
                column: 1 + mColIdx,
                x: colX,
                y: colStartY + idx * (MISSION_H + ROW_GAP),
                width: MISSION_W,
                height: MISSION_H,
                assistantId: owner?.id ?? mission.leadAssistantId,
                assistant: owner,
                mission,
                delegation,
                artifactCount: artifactCountByMission?.get(mission.id) ?? 0,
              });

              const validMissionDeps = (mission.dependsOnMissionIds ?? []).filter((dep) =>
                missionEntryById.has(dep),
              );
              if (validMissionDeps.length === 0) {
                rawEdges.push({
                  from: chiefNodeId,
                  to: mId,
                  tone: mTone,
                  animated:
                    mTone === 'running'
                    || Boolean(delegation && isActiveDelegationStatus(delegation.status)),
                });
              } else {
                for (const depId of validMissionDeps) {
                  rawEdges.push({
                    from: `mission:${depId}`,
                    to: mId,
                    tone: mTone,
                    animated: mTone === 'running',
                  });
                }
              }
            });
          }

          // Place worker columns downstream of the chain's rightmost mission column
          const workerBaseX = baseMissionX + (maxMissionCol + 1) * (MISSION_W + COL_GAP);
          const groupedWorkersByCol = new Map<
            number,
            Array<{ entry: (typeof enrichedMissions)[number]; worker: WorkerRunRecord }>
          >();
          for (const entry of group) {
            const wCols = workerColsByMission.get(entry.mission.id);
            if (!wCols) continue;
            for (const [colIdx, colWorkers] of wCols.entries()) {
              const list = groupedWorkersByCol.get(colIdx) ?? [];
              for (const w of colWorkers) {
                list.push({ entry, worker: w });
              }
              groupedWorkersByCol.set(colIdx, list);
            }
          }

          for (const [colIdx, colItems] of groupedWorkersByCol.entries()) {
            const colH = colItems.length * WORKER_H + Math.max(0, colItems.length - 1) * ROW_GAP;
            const colStartY = startY + (branchHeight - colH) / 2;
            const colX = workerBaseX + colIdx * (WORKER_W + COL_GAP);

            colItems.forEach(({ entry, worker: w }, idx) => {
              const wNodeId = `worker:${w.id}`;
              const wTone = workerTone(w.status);
              const workerById = new Map(entry.missionWorkers.map((x) => [x.id, x]));
              nodes.push({
                id: wNodeId,
                kind: 'worker',
                title: w.title || w.roleName,
                subtitle: w.handoff?.summary || w.mandate.goal || `${w.roleName} · ${shortEngineBadge(w.engine)}`,
                badge: `${w.roleName} · ${shortEngineBadge(w.engine)}`,
                tone: wTone,
                column: 2 + maxMissionCol + colIdx,
                x: colX,
                y: colStartY + idx * (WORKER_H + ROW_GAP),
                width: WORKER_W,
                height: WORKER_H,
                assistantId: entry.owner?.id ?? w.leadAssistantId,
                assistant: entry.owner,
                mission: entry.mission,
                worker: w,
              });

              const validDeps = (w.dependsOn ?? []).filter((dep) => workerById.has(dep));
              if (validDeps.length === 0) {
                rawEdges.push({
                  from: `mission:${entry.mission.id}`,
                  to: wNodeId,
                  tone: wTone,
                  animated: wTone === 'running',
                });
              } else {
                for (const depId of validDeps) {
                  rawEdges.push({
                    from: `worker:${depId}`,
                    to: wNodeId,
                    tone: wTone,
                    animated: wTone === 'running',
                  });
                }
              }
            });
          }

          // Place approval gate nodes downstream of workers/missions in this chain
          if (totalApprovalsInGroup.length > 0) {
            const approvalColOffset = maxWorkerColOffset + 1;
            const approvalX = workerBaseX + approvalColOffset * (WORKER_W + COL_GAP);
            const colH =
              totalApprovalsInGroup.length * APPROVAL_H
              + Math.max(0, totalApprovalsInGroup.length - 1) * ROW_GAP;
            const colStartY = startY + (branchHeight - colH) / 2;

            totalApprovalsInGroup.forEach((apr, idx) => {
              const parentEntry = missionEntryById.get(apr.missionId);
              const aNodeId = `approval:${apr.id}`;
              nodes.push({
                id: aNodeId,
                kind: 'approval',
                title: apr.title,
                subtitle: apr.diffStats || apr.summary || '等待确认后合并或采纳',
                badge: '待拍板',
                tone: 'warn',
                column: 2 + maxMissionCol + approvalColOffset,
                x: approvalX,
                y: colStartY + idx * (APPROVAL_H + ROW_GAP),
                width: APPROVAL_W,
                height: APPROVAL_H,
                assistantId: parentEntry?.owner?.id ?? apr.leadAssistantId,
                assistant: parentEntry?.owner,
                mission: parentEntry?.mission,
                approval: apr,
              });

              const hasWorkerParent = Boolean(
                apr.workerId
                  && parentEntry?.missionWorkers.some((w) => w.id === apr.workerId),
              );
              const parentId = hasWorkerParent
                ? `worker:${apr.workerId}`
                : `mission:${apr.missionId}`;
              rawEdges.push({
                from: parentId,
                to: aNodeId,
                tone: 'warn',
                animated: true,
              });
            });
          }
        },
      });
    }
  }

  let cursorY = PAD_Y;
  for (const branch of branches) {
    branch.place(cursorY);
    cursorY += branch.branchHeight + ROW_GAP;
  }

  const totalContentHeight = Math.max(
    CHIEF_H + PAD_Y * 2,
    cursorY - (branches.length > 0 ? ROW_GAP : 0) + PAD_Y,
  );

  // Place Chief root node vertically centered
  const chiefNode: WorkflowGraphNode = {
    id: chiefNodeId,
    kind: 'chief',
    title: chiefDisplayName,
    subtitle: `${runningCount} 进行中 · ${approvals.length} 待拍板 · ${assistants.length} 位助理`,
    badge: `L2 · ${chiefEngineBadge}`,
    tone: chiefTone,
    column: 0,
    x: PAD_X,
    y: Math.max(PAD_Y, (totalContentHeight - CHIEF_H) / 2),
    width: CHIEF_W,
    height: CHIEF_H,
  };
  nodes.unshift(chiefNode);

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const edges: WorkflowGraphEdge[] = [];
  for (let i = 0; i < rawEdges.length; i += 1) {
    const edge = rawEdges[i];
    const fromNode = nodeMap.get(edge.from);
    const toNode = nodeMap.get(edge.to);
    if (!fromNode || !toNode) continue;
    edges.push({
      id: `${edge.from}->${edge.to}#${i}`,
      from: edge.from,
      to: edge.to,
      tone: edge.tone,
      animated: edge.animated,
      path: buildCubicEdgePath(fromNode, toNode),
    });
  }

  const maxRight = nodes.reduce((acc, n) => Math.max(acc, n.x + n.width), CHIEF_W + PAD_X);
  const maxBottom = nodes.reduce((acc, n) => Math.max(acc, n.y + n.height), CHIEF_H + PAD_Y);

  return {
    nodes,
    edges,
    width: maxRight + PAD_X,
    height: maxBottom + PAD_Y,
    stats: {
      running: runningCount,
      pendingApprovals: approvals.length,
      completed: completedCount,
      failed: failedCount,
    },
  };
}
