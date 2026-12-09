import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  FolderGit2,
  GitBranch,
  Layers,
  LayoutGrid,
  List,
  Maximize2,
  MessageSquare,
  Minus,
  Play,
  Plus,
  Quote,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Workflow,
  X,
} from 'lucide-react';
import { Button } from '@openbitfun/ui';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import { notificationService } from '@/shared/notification-system';
import type {
  ApprovalItem,
  DispatchMissionRequest,
  ExecutionOptions,
  MissionRecord,
  UpsertWorkflowDraftRequest,
  WorkflowDraftRecord,
  WorkflowDraftStep,
} from '@/core/super-agent';
import { pickExecutionOptions } from '@/core/super-agent/types';
import { DelegationProgressLine } from './DelegationProgressLine';
import { ExecutionSettings, MissionExecutionSettings, type DispatchSettingsSeed } from './ExecutionSettings';
import type { ProjectRepoOption } from './DispatchMissionModal';
import {
  matchesAssistantId,
  type AssistantViewItem,
  type LiveTarget,
} from './superAgentViewModel';
import {
  NODE_H,
  NODE_W,
  applyNodePositionOverrides,
  buildBezierPath,
  buildMissionCanvasGraph,
  findNearestSpliceEdge,
  spliceDraftStepOnEdge,
  wouldCreateStepCycle,
  type CanvasGraphNode,
  type CanvasScope,
} from './superAgentMissionCanvasLayout';

export type DraftTemplateKind = 'blank' | 'implement_review' | 'parallel_race' | 'three_stage_relay';

export interface SuperAgentMissionCanvasProps {
  scopes: CanvasScope[];
  activeScopeId?: string | null;
  onActiveScopeChange?: (scopeId: string | null) => void;
  pendingApprovals?: ApprovalItem[];
  onApproveAll?: (items: ApprovalItem[]) => void;
  assistants: AssistantViewItem[];
  assistantLookup: AssistantViewItem[];
  projectRepos: ProjectRepoOption[];
  selectedAssistant?: AssistantViewItem;
  onSelectAssistant?: (assistantId: string | null) => void;
  onOpenPreviewForAssistant?: (assistantId: string) => void;
  artifactCountByAssistant?: Map<string, number>;
  rightExpanded: boolean;
  onToggleRightExpanded?: () => void;
  viewMode: 'canvas' | 'list';
  onViewModeChange: (mode: 'canvas' | 'list') => void;
  busyAction: string | null;
  steerDrafts: Partial<Record<string, string>>;
  onSteerDraftChange: (workerId: string, value: string) => void;
  onClearSteerDraft: (workerId: string, expected: string) => void;
  onOpenLiveTarget: (target: LiveTarget) => void;
  onOpenPreviewForMission?: (missionId: string, approvalId?: string) => void;
  onQuoteToChief: (label: string, text?: string) => void;
  onApproveSingle: (item: ApprovalItem, decision: 'approve' | 'reject') => void;
  onResumeWorker: (workerId: string, overrideEngine?: string) => void;
  onSteerWorker?: (workerId: string, content: string) => Promise<boolean>;
  onCancelMission?: (missionId: string) => void;
  onRetryMission?: (mission: MissionRecord) => void;
  onConfigureDispatch?: (seed: DispatchSettingsSeed) => void;
  onDispatchFollowUp?: (request: DispatchMissionRequest) => Promise<void>;
  onUpsertWorkflowDraft?: (request: UpsertWorkflowDraftRequest) => Promise<WorkflowDraftRecord>;
  onDiscardWorkflowDraft?: (draftId: string) => Promise<boolean>;
  onLaunchWorkflowDraft?: (draftId: string) => Promise<{ workflowId: string } | undefined>;
}

const MIN_ZOOM = 0.55;
const MAX_ZOOM = 1.45;

export function makeStepId(): string {
  return `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function pickAssistant(assistants: AssistantViewItem[], index: number): string {
  if (assistants.length === 0) return 'assistant-default';
  return assistants[index % assistants.length].id;
}

function pickDifferentEngineAssistant(
  assistants: AssistantViewItem[],
  excludeIds: string[],
  avoidEngine?: string,
): string {
  const candidates = assistants.filter((a) => !excludeIds.includes(a.id));
  if (avoidEngine) {
    const diff = candidates.find((a) => a.engine.toLowerCase() !== avoidEngine.toLowerCase());
    if (diff) return diff.id;
  }
  return candidates[0]?.id ?? assistants[0]?.id ?? 'assistant-default';
}

export function buildTemplateDraft(
  kind: DraftTemplateKind,
  assistants: AssistantViewItem[],
  defaultRepo?: ProjectRepoOption,
  initialAssistantId?: string,
): UpsertWorkflowDraftRequest {
  const firstId = initialAssistantId ?? pickAssistant(assistants, 0);
  const firstEngine = assistants.find((a) => a.id === firstId)?.engine;
  const secondId = pickDifferentEngineAssistant(assistants, [firstId], firstEngine);
  const thirdId = pickDifferentEngineAssistant(assistants, [firstId, secondId], firstEngine);

  const base = {
    source: 'user' as const,
    workspacePath: defaultRepo?.rootPath,
    projectWorkspaceId: defaultRepo?.id,
  };

  if (kind === 'implement_review') {
    return {
      ...base,
      title: '实现 + 独立挑刺',
      summary: '先由主程完成实现与自测，再由另一位助理独立审查挑刺',
      steps: [
        {
          id: 'step_impl',
          title: '方案实现与自测',
          summary: '完成核心实现并补充验证结果',
          leadAssistantId: firstId,
          dependsOnStepIds: [],
          doneMeans: '完成改动并通过定向检查',
          readonly: false,
        },
        {
          id: 'step_review',
          title: '独立审查与挑刺',
          summary: '独立审查上一步实现，指出边界缺陷、回归风险与可简化之处',
          leadAssistantId: secondId,
          dependsOnStepIds: ['step_impl'],
          doneMeans: '输出审查结论与风险清单',
          readonly: true,
        },
      ],
    };
  }

  if (kind === 'parallel_race') {
    const racers = Array.from(new Set([firstId, secondId]));
    return {
      ...base,
      title: '多模型并行赛马',
      summary: '两位异构助理并行给出方案，便于横向对比',
      steps: racers.map((aid, idx) => {
        const label = assistants.find((a) => a.id === aid)?.displayLabel ?? aid;
        return {
          id: `step_race_${idx + 1}`,
          title: `方案路线 ${idx + 1}（${label}）`,
          summary: '独立给出可执行方案、关键取舍与实现要点',
          leadAssistantId: aid,
          dependsOnStepIds: [],
          doneMeans: '输出完整可对比的方案与理由',
          readonly: true,
        };
      }),
    };
  }

  if (kind === 'three_stage_relay') {
    return {
      ...base,
      title: '三段接力（调研 → 实现 → 验收）',
      summary: '先只读调研定边界，再编码实现，最后独立验收',
      steps: [
        {
          id: 'step_research',
          title: '调研与方案边界',
          summary: '摸清现状代码与约束，输出清晰落地步骤',
          leadAssistantId: thirdId,
          dependsOnStepIds: [],
          doneMeans: '输出明确边界与实施清单',
          readonly: true,
        },
        {
          id: 'step_build',
          title: '编码实现',
          summary: '按前置调研结论完成实现',
          leadAssistantId: firstId,
          dependsOnStepIds: ['step_research'],
          doneMeans: '完成代码改动与基础自测',
          readonly: false,
        },
        {
          id: 'step_verify',
          title: '独立验收',
          summary: '独立验证功能闭环、边界条件与回归测试',
          leadAssistantId: secondId,
          dependsOnStepIds: ['step_build'],
          doneMeans: '给出通过或打回结论',
          readonly: true,
        },
      ],
    };
  }

  const firstLabel = assistants.find((a) => a.id === firstId)?.displayLabel;
  return {
    ...base,
    title: '新协作规划',
    summary: '',
    steps: [
      {
        id: makeStepId(),
        title: firstLabel ? `${firstLabel} 的第一步任务` : '第一步任务',
        summary: '',
        leadAssistantId: firstId,
        dependsOnStepIds: [],
        doneMeans: '',
        readonly: false,
      },
    ],
  };
}

interface QuickPickMenuState {
  fromStepId: string;
  stageX: number;
  stageY: number;
  vpX: number;
  vpY: number;
}

interface DockDragState {
  assistant: AssistantViewItem;
  startX: number;
  startY: number;
  curX: number;
  curY: number;
  moved: boolean;
  hoverStepId: string | null;
  hoverEdgeId: string | null;
  inCanvas: boolean;
}

interface ConnectDragState {
  fromStepId: string;
  startClientX: number;
  startClientY: number;
  startX: number;
  startY: number;
  curX: number;
  curY: number;
  moved: boolean;
  targetStepId: string | null;
}

const SuperAgentMissionCanvas: React.FC<SuperAgentMissionCanvasProps> = ({
  scopes,
  activeScopeId: controlledActiveScopeId,
  onActiveScopeChange,
  pendingApprovals = [],
  onApproveAll,
  assistants,
  assistantLookup,
  projectRepos,
  selectedAssistant,
  onSelectAssistant,
  onOpenPreviewForAssistant,
  artifactCountByAssistant,
  rightExpanded,
  onViewModeChange,
  busyAction,
  steerDrafts,
  onSteerDraftChange,
  onClearSteerDraft,
  onOpenLiveTarget,
  onOpenPreviewForMission,
  onQuoteToChief,
  onApproveSingle,
  onResumeWorker,
  onSteerWorker,
  onCancelMission,
  onRetryMission,
  onConfigureDispatch,
  onDispatchFollowUp,
  onUpsertWorkflowDraft,
  onDiscardWorkflowDraft,
  onLaunchWorkflowDraft,
}) => {
  const [internalActiveScopeId, setInternalActiveScopeId] = useState<string | null>(() => scopes[0]?.id ?? null);
  const activeScopeId = controlledActiveScopeId !== undefined ? controlledActiveScopeId : internalActiveScopeId;
  const setActiveScopeId = useCallback(
    (next: string | null) => {
      if (onActiveScopeChange) onActiveScopeChange(next);
      else setInternalActiveScopeId(next);
    },
    [onActiveScopeChange],
  );

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [expandedWorkerMissionIds, setExpandedWorkerMissionIds] = useState<Set<string>>(() => new Set());
  const [dismissedChiefBannerId, setDismissedChiefBannerId] = useState<string | null>(null);
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const scopeMenuRef = useRef<HTMLDivElement | null>(null);

  // Per-scope freely dragged node coordinates (cleared on "自动整理")
  const [nodeOverridesByScope, setNodeOverridesByScope] = useState<
    Record<string, Record<string, { x: number; y: number }>>
  >({});

  // Local optimistic editing copy of the currently focused draft
  const [localDraft, setLocalDraft] = useState<WorkflowDraftRecord | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirtyDraftRef = useRef<WorkflowDraftRecord | null>(null);

  // Inline follow-up relay composer for live mission nodes
  const [followUpParentId, setFollowUpParentId] = useState<string | null>(null);
  const [followUpAssistantId, setFollowUpAssistantId] = useState<string>('');
  const [followUpTitle, setFollowUpTitle] = useState('');
  const [followUpSummary, setFollowUpSummary] = useState('');
  const [followUpReadonly, setFollowUpReadonly] = useState(false);
  const [followUpExecution, setFollowUpExecution] = useState<ExecutionOptions>({});

  // Virtual camera state (pan + zoom)
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const panRef = useRef(pan);
  panRef.current = pan;

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const nodeElMapRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const edgePathElMapRef = useRef<Map<string, SVGPathElement>>(new Map());
  const edgeDelElMapRef = useRef<Map<string, HTMLButtonElement>>(new Map());

  // Zero-re-render drag refs (GPU translate3d during mousemove -> commit once on mouseup)
  const panDragRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    curX: number;
    curY: number;
    rafId: number | null;
  } | null>(null);
  const nodeDragRef = useRef<{
    scopeId: string;
    nodeId: string;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    dx: number;
    dy: number;
    moved: boolean;
    rafId: number | null;
  } | null>(null);

  const [connecting, setConnecting] = useState<ConnectDragState | null>(null);
  const [dockDrag, setDockDrag] = useState<DockDragState | null>(null);
  const [quickPick, setQuickPick] = useState<QuickPickMenuState | null>(null);
  const suppressNodeClickRef = useRef(false);
  const suppressPortClickRef = useRef(false);
  const suppressDockClickRef = useRef(false);

  // Track seen draft IDs so when Chief pushes a fresh draft via MCP we auto-focus it
  const seenDraftIdsRef = useRef<Set<string>>(
    new Set(scopes.filter((s) => s.kind === 'draft' && s.draft).map((s) => s.draft!.id)),
  );

  useEffect(() => {
    const currentDrafts = scopes.filter((s) => s.kind === 'draft' && s.draft).map((s) => s.draft!);
    let newlyProposed: WorkflowDraftRecord | null = null;
    for (const draft of currentDrafts) {
      if (!seenDraftIdsRef.current.has(draft.id)) {
        seenDraftIdsRef.current.add(draft.id);
        if (draft.source === 'chief' || !newlyProposed) {
          newlyProposed = draft;
        }
      }
    }
    if (newlyProposed) {
      setActiveScopeId(`draft:${newlyProposed.id}`);
      setSelectedNodeId(newlyProposed.steps[0] ? `draft:${newlyProposed.steps[0].id}` : null);
      setDismissedChiefBannerId(null);
    }
  }, [scopes, setActiveScopeId]);

  useEffect(() => {
    if (!scopeMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!scopeMenuRef.current?.contains(event.target as Node)) {
        setScopeMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [scopeMenuOpen]);

  const activeScope = useMemo<CanvasScope | null>(() => {
    if (scopes.length === 0) return null;
    if (activeScopeId) {
      const exact = scopes.find((s) => s.id === activeScopeId);
      if (exact) return exact;
    }
    return scopes[0];
  }, [activeScopeId, scopes]);

  const prevScopeIdRef = useRef<string | null>(activeScope?.id ?? null);
  useEffect(() => {
    const curId = activeScope?.id ?? null;
    if (prevScopeIdRef.current !== curId) {
      prevScopeIdRef.current = curId;
      setQuickPick(null);
      setFollowUpParentId(null);
    }
  }, [activeScope?.id]);

  const remoteDraft = activeScope?.kind === 'draft' ? activeScope.draft : undefined;
  useEffect(() => {
    if (remoteDraft) {
      const remote = remoteDraft;
      setLocalDraft((prev) => {
        if (!prev || prev.id !== remote.id) return remote;
        if (!dirtyDraftRef.current || dirtyDraftRef.current.id !== remote.id) {
          return remote;
        }
        return prev;
      });
    } else {
      setLocalDraft(null);
    }
  }, [remoteDraft]);

  const effectiveScope = useMemo<CanvasScope | null>(() => {
    if (!activeScope) return null;
    if (activeScope.kind === 'draft' && localDraft && activeScope.draft?.id === localDraft.id) {
      return {
        ...activeScope,
        title: localDraft.title || '未命名规划',
        draft: localDraft,
        totalCount: localDraft.steps.length,
        isParallelRace:
          localDraft.steps.length >= 2
          && localDraft.steps.every((s) => !(s.dependsOnStepIds?.length)),
      };
    }
    return activeScope;
  }, [activeScope, localDraft]);

  const baseGraph = useMemo(() => {
    if (!effectiveScope) {
      return { nodes: [], edges: [], groups: [], width: 520, height: 240 };
    }
    return buildMissionCanvasGraph({
      scope: effectiveScope,
      assistantLookup,
      expandedWorkerMissionIds,
    });
  }, [assistantLookup, effectiveScope, expandedWorkerMissionIds]);

  const currentScopeOverrides = effectiveScope ? nodeOverridesByScope[effectiveScope.id] : undefined;

  const graph = useMemo(
    () => applyNodePositionOverrides(baseGraph, currentScopeOverrides),
    [baseGraph, currentScopeOverrides],
  );
  const graphRef = useRef(graph);
  graphRef.current = graph;

  const selectedNode: CanvasGraphNode | null = useMemo(() => {
    if (!selectedNodeId) return null;
    return graph.nodes.find((n) => n.id === selectedNodeId) ?? null;
  }, [graph.nodes, selectedNodeId]);

  const setNodeOverride = useCallback((scopeId: string, nodeId: string, x: number, y: number) => {
    setNodeOverridesByScope((prev) => ({
      ...prev,
      [scopeId]: {
        ...(prev[scopeId] ?? {}),
        [nodeId]: { x: Math.round(x), y: Math.round(y) },
      },
    }));
  }, []);

  const handleFitView = useCallback(() => {
    const el = viewportRef.current;
    const currentGraph = graphRef.current;
    if (!el || currentGraph.nodes.length === 0) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    const minX = Math.min(...currentGraph.nodes.map((n) => n.x));
    const minY = Math.min(...currentGraph.nodes.map((n) => n.y));
    const maxX = Math.max(...currentGraph.nodes.map((n) => n.x + n.width));
    const maxY = Math.max(...currentGraph.nodes.map((n) => n.y + n.height));
    const contentW = Math.max(260, maxX - minX);
    const contentH = Math.max(140, maxY - minY);
    const padX = 48;
    const padTop = 32;
    const padBottom = 80;
    const availW = Math.max(180, rect.width - padX * 2);
    const availH = Math.max(140, rect.height - padTop - padBottom);
    const nextZoom = Math.max(MIN_ZOOM, Math.min(1, Math.min(availW / contentW, availH / contentH)));
    const roundedZoom = Math.round(nextZoom * 100) / 100;
    const centeredX = Math.round((rect.width - contentW * roundedZoom) / 2 - minX * roundedZoom);
    const centeredY = Math.round(padTop + (availH - contentH * roundedZoom) / 2 - minY * roundedZoom);
    setZoom(roundedZoom);
    setPan({ x: centeredX, y: centeredY });
  }, []);

  const handleAutoLayout = useCallback(() => {
    if (!effectiveScope) return;
    setNodeOverridesByScope((prev) => {
      if (!prev[effectiveScope.id]) return prev;
      const next = { ...prev };
      delete next[effectiveScope.id];
      return next;
    });
    window.requestAnimationFrame(() => handleFitView());
    notificationService.success('已一键整理画布排版');
  }, [effectiveScope, handleFitView]);

  const lastFittedKeyRef = useRef<string>('');
  useEffect(() => {
    const key = `${effectiveScope?.id ?? 'empty'}:${rightExpanded ? 'wide' : 'split'}`;
    if (lastFittedKeyRef.current !== key) {
      lastFittedKeyRef.current = key;
      const timer = window.requestAnimationFrame(() => handleFitView());
      return () => window.cancelAnimationFrame(timer);
    }
    return undefined;
  }, [effectiveScope?.id, handleFitView, rightExpanded]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (quickPick) {
          setQuickPick(null);
        } else if (scopeMenuOpen) {
          setScopeMenuOpen(false);
        } else if (selectedNodeId) {
          setSelectedNodeId(null);
          setFollowUpParentId(null);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [quickPick, scopeMenuOpen, selectedNodeId]);

  const flushDraftSave = useCallback(
    async (draftToSave?: WorkflowDraftRecord | null) => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const target = draftToSave ?? dirtyDraftRef.current;
      if (!target || !onUpsertWorkflowDraft) return target;
      const saved = await onUpsertWorkflowDraft({
        id: target.id,
        title: target.title.trim() || '未命名规划',
        summary: target.summary,
        source: target.source,
        workspacePath: target.workspacePath ?? undefined,
        projectWorkspaceId: target.projectWorkspaceId ?? undefined,
        steps: target.steps,
      });
      // Until the host acknowledges this very edit, an overview refresh may
      // still contain the old draft. Never wipe a newer edit on acknowledgement.
      if (dirtyDraftRef.current === target) {
        dirtyDraftRef.current = null;
        setLocalDraft((prev) => prev === target ? saved : prev);
      }
      return saved;
    },
    [onUpsertWorkflowDraft],
  );

  const scheduleDraftSave = useCallback(
    (nextDraft: WorkflowDraftRecord) => {
      setLocalDraft(nextDraft);
      dirtyDraftRef.current = nextDraft;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        void flushDraftSave(nextDraft).catch(() => {});
      }, 450);
    },
    [flushDraftSave],
  );

  useEffect(() => () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
  }, []);

  const mutateDraft = useCallback(
    (updater: (prev: WorkflowDraftRecord) => WorkflowDraftRecord) => {
      setLocalDraft((prev) => {
        if (!prev) return prev;
        const next = updater(prev);
        dirtyDraftRef.current = next;
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
          void flushDraftSave(next).catch(() => {});
        }, 450);
        return next;
      });
    },
    [flushDraftSave],
  );

  const handleCreateDraft = useCallback(
    async (kind: DraftTemplateKind, initialAssistantId?: string) => {
      if (!onUpsertWorkflowDraft) return;
      try {
        const req = buildTemplateDraft(kind, assistants, projectRepos[0], initialAssistantId);
        const created = await onUpsertWorkflowDraft(req);
        seenDraftIdsRef.current.add(created.id);
        setLocalDraft(created);
        setActiveScopeId(`draft:${created.id}`);
        setSelectedNodeId(created.steps[0] ? `draft:${created.steps[0].id}` : null);
      } catch (error) {
        notificationService.error(error instanceof Error ? error.message : '创建规划草案失败');
      }
    },
    [assistants, onUpsertWorkflowDraft, projectRepos, setActiveScopeId],
  );

  const handleAddDraftStep = useCallback(
    (
      afterStepId?: string,
      options?: {
        assistantId?: string;
        position?: { x: number; y: number };
      },
    ) => {
      if (!localDraft) return;
      const newId = makeStepId();
      const parentStep = afterStepId ? localDraft.steps.find((s) => s.id === afterStepId) : undefined;
      const parentEngine = assistants.find((a) => matchesAssistantId(parentStep?.leadAssistantId, a))?.engine;
      const defaultLead =
        options?.assistantId
        ?? (parentStep
          ? pickDifferentEngineAssistant(assistants, [parentStep.leadAssistantId], parentEngine)
          : pickAssistant(assistants, localDraft.steps.length));
      const leadLabel = assistants.find((a) => a.id === defaultLead)?.displayLabel;
      const nextStep: WorkflowDraftStep = {
        id: newId,
        title: afterStepId
          ? leadLabel
            ? `接力 · ${leadLabel}`
            : `接力步骤 ${localDraft.steps.length + 1}`
          : leadLabel
            ? `${leadLabel} 的新任务`
            : `并行步骤 ${localDraft.steps.length + 1}`,
        summary: '',
        leadAssistantId: defaultLead,
        dependsOnStepIds: afterStepId ? [afterStepId] : [],
        doneMeans: '',
        readonly: false,
      };
      const nextDraft: WorkflowDraftRecord = {
        ...localDraft,
        steps: [...localDraft.steps, nextStep],
        updatedAt: new Date().toISOString(),
      };
      scheduleDraftSave(nextDraft);
      if (options?.position && effectiveScope) {
        setNodeOverride(effectiveScope.id, `draft:${newId}`, options.position.x, options.position.y);
      }
      setSelectedNodeId(`draft:${newId}`);
    },
    [assistants, effectiveScope, localDraft, scheduleDraftSave, setNodeOverride],
  );

  const handleSpliceDraftStepOnEdge = useCallback(
    (fromStepId: string, toStepId: string, assistantId: string, position?: { x: number; y: number }) => {
      if (!localDraft) return;
      const newId = makeStepId();
      const leadLabel = assistants.find((a) => a.id === assistantId)?.displayLabel;
      const midStep: WorkflowDraftStep = {
        id: newId,
        title: leadLabel ? `插队 · ${leadLabel}` : '中间步骤',
        summary: '',
        leadAssistantId: assistantId,
        dependsOnStepIds: [fromStepId],
        doneMeans: '',
        readonly: false,
      };
      const nextSteps = spliceDraftStepOnEdge(localDraft.steps, fromStepId, toStepId, midStep);
      scheduleDraftSave({ ...localDraft, steps: nextSteps, updatedAt: new Date().toISOString() });
      if (position && effectiveScope) {
        setNodeOverride(effectiveScope.id, `draft:${newId}`, position.x - NODE_W / 2, position.y - NODE_H / 2);
      }
      setSelectedNodeId(`draft:${newId}`);
      notificationService.success(leadLabel ? `已将 ${leadLabel} 插队插入连线中间` : '已在连线中间插入新步骤');
    },
    [assistants, effectiveScope, localDraft, scheduleDraftSave, setNodeOverride],
  );

  const handleDeleteDraftStep = useCallback(
    (stepId: string) => {
      if (!localDraft) return;
      if (localDraft.steps.length <= 1) {
        notificationService.warning('规划至少需要保留 1 个步骤');
        return;
      }
      const nextSteps = localDraft.steps
        .filter((s) => s.id !== stepId)
        .map((s) => ({
          ...s,
          dependsOnStepIds: (s.dependsOnStepIds ?? []).filter((d) => d !== stepId),
        }));
      scheduleDraftSave({ ...localDraft, steps: nextSteps, updatedAt: new Date().toISOString() });
      setSelectedNodeId(nextSteps[0] ? `draft:${nextSteps[0].id}` : null);
    },
    [localDraft, scheduleDraftSave],
  );

  const handleConnectDraftSteps = useCallback(
    (fromStepId: string, toStepId: string) => {
      if (!localDraft || fromStepId === toStepId) return;
      const target = localDraft.steps.find((s) => s.id === toStepId);
      if (!target) return;
      if (target.dependsOnStepIds.includes(fromStepId)) return;
      if (wouldCreateStepCycle(localDraft.steps, fromStepId, toStepId)) {
        notificationService.warning('不能创建循环依赖');
        return;
      }
      const nextSteps = localDraft.steps.map((s) =>
        s.id === toStepId
          ? { ...s, dependsOnStepIds: [...s.dependsOnStepIds, fromStepId] }
          : s,
      );
      scheduleDraftSave({ ...localDraft, steps: nextSteps, updatedAt: new Date().toISOString() });
    },
    [localDraft, scheduleDraftSave],
  );

  const handleRemoveDraftEdge = useCallback(
    (fromStepId: string, toStepId: string) => {
      if (!localDraft) return;
      const nextSteps = localDraft.steps.map((s) =>
        s.id === toStepId
          ? { ...s, dependsOnStepIds: s.dependsOnStepIds.filter((d) => d !== fromStepId) }
          : s,
      );
      scheduleDraftSave({ ...localDraft, steps: nextSteps, updatedAt: new Date().toISOString() });
    },
    [localDraft, scheduleDraftSave],
  );

  const handleReassignDraftStep = useCallback(
    (stepId: string, assistant: AssistantViewItem) => {
      mutateDraft((prev) => ({
        ...prev,
        steps: prev.steps.map((s) =>
          s.id === stepId ? { ...s, leadAssistantId: assistant.id } : s,
        ),
        updatedAt: new Date().toISOString(),
      }));
      notificationService.success(`已改派给 ${assistant.displayLabel}`);
    },
    [mutateDraft],
  );

  const handleLaunchDraft = useCallback(async () => {
    if (!localDraft || !onLaunchWorkflowDraft) return;
    const emptyTitleStep = localDraft.steps.find((s) => !s.title.trim());
    if (emptyTitleStep) {
      notificationService.warning('请先为每个步骤填写标题');
      setSelectedNodeId(`draft:${emptyTitleStep.id}`);
      return;
    }
    try {
      await flushDraftSave(localDraft);
      const result = await onLaunchWorkflowDraft(localDraft.id);
      if (result?.workflowId) {
        setActiveScopeId(`wf:${result.workflowId}`);
        setSelectedNodeId(null);
      }
    } catch (error) {
      notificationService.error(error instanceof Error ? error.message : '启动规划失败');
    }
  }, [flushDraftSave, localDraft, onLaunchWorkflowDraft, setActiveScopeId]);

  const handleDiscardDraft = useCallback(async () => {
    if (!localDraft || !onDiscardWorkflowDraft) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    dirtyDraftRef.current = null;
    try {
      await onDiscardWorkflowDraft(localDraft.id);
      setLocalDraft(null);
      setSelectedNodeId(null);
      setActiveScopeId(null);
    } catch (error) {
      notificationService.error(error instanceof Error ? error.message : '丢弃规划失败');
    }
  }, [localDraft, onDiscardWorkflowDraft, setActiveScopeId]);

  const handleStartFollowUp = useCallback(
    (mission: MissionRecord) => {
      const parentAssistant = assistantLookup.find((a) => matchesAssistantId(mission.leadAssistantId, a));
      const suggestedId = pickDifferentEngineAssistant(
        assistants,
        parentAssistant ? [parentAssistant.id] : [],
        parentAssistant?.engine,
      );
      setFollowUpParentId(mission.id);
      setFollowUpAssistantId(suggestedId);
      setFollowUpTitle(`接力审查 · ${mission.title}`);
      setFollowUpSummary(`承接「${mission.title}」的成果继续推进或独立验收。`);
      setFollowUpReadonly(false);
      setFollowUpExecution({});
    },
    [assistantLookup, assistants],
  );

  const handleSubmitFollowUp = useCallback(
    async (e: React.FormEvent, parentMission: MissionRecord) => {
      e.preventDefault();
      if (!onDispatchFollowUp || !followUpTitle.trim() || !followUpAssistantId) return;
      const wfId = parentMission.workflowId?.trim() || `wf_relay_${parentMission.id.slice(0, 8)}`;
      try {
        await onDispatchFollowUp({
          ...pickExecutionOptions(followUpExecution),
          callerTier: 'chief',
          leadAssistantId: followUpAssistantId,
          title: followUpTitle.trim(),
          summary: followUpSummary.trim() || undefined,
          kind: 'solo',
          workflowId: wfId,
          dependsOnMissionIds: [parentMission.id],
          workspacePath: parentMission.workspacePath ?? undefined,
          templateIds: followUpReadonly ? ['researcher'] : [],
        });
        setFollowUpParentId(null);
        setFollowUpTitle('');
        setFollowUpSummary('');
      } catch {
        // Error surfaced by parent handler
      }
    },
    [followUpAssistantId, followUpExecution, followUpReadonly, followUpSummary, followUpTitle, onDispatchFollowUp],
  );

  const clientToStage = useCallback((clientX: number, clientY: number) => {
    const el = viewportRef.current;
    if (!el) return { stageX: 0, stageY: 0, vpX: 0, vpY: 0, inCanvas: false };
    const rect = el.getBoundingClientRect();
    const vpX = clientX - rect.left;
    const vpY = clientY - rect.top;
    const inCanvas = vpX >= 0 && vpY >= 0 && vpX <= rect.width && vpY <= rect.height;
    return {
      stageX: (vpX - panRef.current.x) / zoomRef.current,
      stageY: (vpY - panRef.current.y) / zoomRef.current,
      vpX,
      vpY,
      inCanvas,
    };
  }, []);

  // Zero-re-render GPU pan & node drag global listeners (mounted once!)
  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      // 1. Canvas Pan (GPU translate3d, zero React re-renders)
      const pDrag = panDragRef.current;
      if (pDrag) {
        pDrag.curX = pDrag.originX + (event.clientX - pDrag.startX);
        pDrag.curY = pDrag.originY + (event.clientY - pDrag.startY);
        if (pDrag.rafId === null) {
          pDrag.rafId = window.requestAnimationFrame(() => {
            pDrag.rafId = null;
            const stageEl = stageRef.current;
            const vpEl = viewportRef.current;
            if (stageEl) {
              stageEl.style.transform = `translate3d(${pDrag.curX}px, ${pDrag.curY}px, 0) scale(${zoomRef.current})`;
            }
            if (vpEl) {
              vpEl.style.backgroundPosition = `${pDrag.curX}px ${pDrag.curY}px`;
            }
          });
        }
        return;
      }

      // 2. Node Drag (GPU translate3d + direct SVG edge path update, zero React re-renders)
      const nDrag = nodeDragRef.current;
      if (nDrag) {
        const rawDx = event.clientX - nDrag.startX;
        const rawDy = event.clientY - nDrag.startY;
        if (!nDrag.moved && Math.hypot(rawDx, rawDy) > 4) {
          nDrag.moved = true;
          const el = nodeElMapRef.current.get(nDrag.nodeId);
          el?.classList.add('is-dragging');
        }
        if (!nDrag.moved) return;

        nDrag.dx = rawDx / zoomRef.current;
        nDrag.dy = rawDy / zoomRef.current;

        const applyFrame = () => {
          nDrag.rafId = null;
          const el = nodeElMapRef.current.get(nDrag.nodeId);
          if (el) {
            el.style.transform = `translate3d(${nDrag.dx}px, ${nDrag.dy}px, 0)`;
          }
          // Update connected SVG edges + edge delete buttons directly on DOM
          const curGraph = graphRef.current;
          const nodeById = new Map(curGraph.nodes.map((n) => [n.id, n]));
          for (const edge of curGraph.edges) {
            if (edge.from !== nDrag.nodeId && edge.to !== nDrag.nodeId) continue;
            const fromNode = nodeById.get(edge.from);
            const toNode = nodeById.get(edge.to);
            if (!fromNode || !toNode) continue;
            const fx = fromNode.x + (edge.from === nDrag.nodeId ? nDrag.dx : 0) + fromNode.width;
            const fy = fromNode.y + (edge.from === nDrag.nodeId ? nDrag.dy : 0) + fromNode.height / 2;
            const tx = toNode.x + (edge.to === nDrag.nodeId ? nDrag.dx : 0);
            const ty = toNode.y + (edge.to === nDrag.nodeId ? nDrag.dy : 0) + toNode.height / 2;
            const { path, midX, midY } = buildBezierPath(fx, fy, tx, ty);
            const pathEl = edgePathElMapRef.current.get(edge.id);
            if (pathEl) pathEl.setAttribute('d', path);
            const delEl = edgeDelElMapRef.current.get(edge.id);
            if (delEl) {
              delEl.style.left = `${midX}px`;
              delEl.style.top = `${midY}px`;
            }
          }
        };

        if (nDrag.rafId === null) {
          nDrag.rafId = window.requestAnimationFrame(applyFrame);
        }
      }
    };

    const onUp = () => {
      const pDrag = panDragRef.current;
      if (pDrag) {
        if (pDrag.rafId !== null) window.cancelAnimationFrame(pDrag.rafId);
        panDragRef.current = null;
        viewportRef.current?.classList.remove('is-panning');
        setPan({ x: Math.round(pDrag.curX), y: Math.round(pDrag.curY) });
      }

      const nDrag = nodeDragRef.current;
      if (nDrag) {
        if (nDrag.rafId !== null) window.cancelAnimationFrame(nDrag.rafId);
        nodeDragRef.current = null;
        const el = nodeElMapRef.current.get(nDrag.nodeId);
        if (el) {
          el.classList.remove('is-dragging');
          el.style.transform = '';
        }
        if (nDrag.moved) {
          suppressNodeClickRef.current = true;
          window.setTimeout(() => {
            suppressNodeClickRef.current = false;
          }, 40);
          setNodeOverride(nDrag.scopeId, nDrag.nodeId, nDrag.origX + nDrag.dx, nDrag.origY + nDrag.dy);
        }
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [setNodeOverride]);

  const handleCanvasMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if (
        (e.target as HTMLElement).closest(
          '.sa2-mc-node, .sa2-mc-edge-del, .sa2-mc-hud, .sa2-mc-top-row, .sa2-mc-bottom-row, .sa2-mc-inspector, .sa2-mc-quick-pick, .sa2-mc-empty',
        )
      ) {
        return;
      }
      setQuickPick(null);
      setScopeMenuOpen(false);
      if (selectedNodeId) {
        setSelectedNodeId(null);
        setFollowUpParentId(null);
      }
      panDragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        originX: panRef.current.x,
        originY: panRef.current.y,
        curX: panRef.current.x,
        curY: panRef.current.y,
        rafId: null,
      };
      viewportRef.current?.classList.add('is-panning');
    },
    [selectedNodeId],
  );

  const isDraftMode = effectiveScope?.kind === 'draft' && Boolean(localDraft);

  const handleCanvasDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!isDraftMode) return;
      if (
        (e.target as HTMLElement).closest(
          '.sa2-mc-node, .sa2-mc-edge-del, .sa2-mc-hud, .sa2-mc-top-row, .sa2-mc-bottom-row, .sa2-mc-inspector, .sa2-mc-quick-pick',
        )
      ) {
        return;
      }
      const { stageX, stageY } = clientToStage(e.clientX, e.clientY);
      handleAddDraftStep(undefined, {
        position: { x: stageX - NODE_W / 2, y: stageY - NODE_H / 2 },
      });
    },
    [clientToStage, handleAddDraftStep, isDraftMode],
  );

  // Drag-to-connect rubber band + drop-on-empty Quick-Pick assistant menu
  useEffect(() => {
    if (!connecting) return;
    const onMove = (event: MouseEvent) => {
      const { stageX, stageY } = clientToStage(event.clientX, event.clientY);
      const moved =
        connecting.moved
        || Math.hypot(event.clientX - connecting.startClientX, event.clientY - connecting.startClientY) > 6;
      const targetEl = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-draft-step-id]');
      const targetStepId =
        targetEl?.dataset.draftStepId && targetEl.dataset.draftStepId !== connecting.fromStepId
          ? targetEl.dataset.draftStepId
          : null;
      setConnecting((prev) =>
        prev ? { ...prev, curX: stageX, curY: stageY, moved, targetStepId } : null,
      );
    };
    const onUp = (event: MouseEvent) => {
      const targetEl = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-draft-step-id]');
      const toStepId = targetEl?.dataset.draftStepId;
      if (connecting.moved) {
        suppressPortClickRef.current = true;
        window.setTimeout(() => {
          suppressPortClickRef.current = false;
        }, 40);
        if (toStepId && toStepId !== connecting.fromStepId) {
          handleConnectDraftSteps(connecting.fromStepId, toStepId);
        } else {
          const { stageX, stageY, vpX, vpY, inCanvas } = clientToStage(event.clientX, event.clientY);
          if (inCanvas) {
            const vpW = viewportRef.current?.clientWidth ?? 600;
            const vpH = viewportRef.current?.clientHeight ?? 400;
            setQuickPick({
              fromStepId: connecting.fromStepId,
              stageX,
              stageY,
              vpX: Math.min(Math.max(12, vpX), Math.max(12, vpW - 220)),
              vpY: Math.min(Math.max(12, vpY), Math.max(12, vpH - 220)),
            });
          }
        }
      }
      setConnecting(null);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [clientToStage, connecting, handleConnectDraftSteps]);

  // Bottom Team Dock drag-to-canvas / drag-to-reassign / drag-to-splice-edge
  useEffect(() => {
    if (!dockDrag) return;
    const onMove = (event: MouseEvent) => {
      const moved =
        dockDrag.moved || Math.hypot(event.clientX - dockDrag.startX, event.clientY - dockDrag.startY) > 5;
      if (!moved) return;
      const { stageX, stageY, inCanvas } = clientToStage(event.clientX, event.clientY);
      const hitNodeEl = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-draft-step-id]');
      const hoverStepId = isDraftMode ? (hitNodeEl?.dataset.draftStepId ?? null) : null;
      let hoverEdgeId: string | null = null;
      if (isDraftMode && !hoverStepId && inCanvas) {
        const nearEdge = findNearestSpliceEdge(graphRef.current.edges, graphRef.current.nodes, stageX, stageY, 26);
        hoverEdgeId = nearEdge?.id ?? null;
      }
      setDockDrag((prev) =>
        prev
          ? {
              ...prev,
              curX: event.clientX,
              curY: event.clientY,
              moved: true,
              hoverStepId,
              hoverEdgeId,
              inCanvas,
            }
          : null,
      );
    };
    const onUp = (event: MouseEvent) => {
      if (dockDrag.moved) {
        suppressDockClickRef.current = true;
        window.setTimeout(() => {
          suppressDockClickRef.current = false;
        }, 40);

        const { stageX, stageY, inCanvas } = clientToStage(event.clientX, event.clientY);
        const hitNodeEl = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-draft-step-id]');
        const dropStepId = isDraftMode ? (hitNodeEl?.dataset.draftStepId ?? null) : null;

        if (dropStepId) {
          handleReassignDraftStep(dropStepId, dockDrag.assistant);
        } else if (isDraftMode && inCanvas) {
          const nearEdge = findNearestSpliceEdge(graphRef.current.edges, graphRef.current.nodes, stageX, stageY, 26);
          if (nearEdge && nearEdge.fromStepId && nearEdge.toStepId) {
            handleSpliceDraftStepOnEdge(nearEdge.fromStepId, nearEdge.toStepId, dockDrag.assistant.id, {
              x: nearEdge.midX,
              y: nearEdge.midY,
            });
          } else {
            handleAddDraftStep(undefined, {
              assistantId: dockDrag.assistant.id,
              position: { x: stageX - NODE_W / 2, y: stageY - NODE_H / 2 },
            });
            notificationService.success(`已把 ${dockDrag.assistant.displayLabel} 拖上画布`);
          }
        } else if (!isDraftMode && inCanvas && onUpsertWorkflowDraft) {
          void handleCreateDraft('blank', dockDrag.assistant.id);
          notificationService.success(`已为 ${dockDrag.assistant.displayLabel} 新建空白协作画布`);
        }
      }
      setDockDrag(null);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [
    clientToStage,
    dockDrag,
    handleAddDraftStep,
    handleCreateDraft,
    handleReassignDraftStep,
    handleSpliceDraftStepOnEdge,
    isDraftMode,
    onUpsertWorkflowDraft,
  ]);

  const handleWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.sa2-mc-inspector, .sa2-mc-quick-pick, .sa2-scope-menu')) {
      return;
    }
    e.preventDefault();
    const el = viewportRef.current;
    const curZoom = zoomRef.current;
    const curPan = panRef.current;
    const factor = e.deltaY < 0 ? 0.08 : -0.08;
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round((curZoom + factor) * 100) / 100));
    if (nextZoom === curZoom) return;
    if (el) {
      const rect = el.getBoundingClientRect();
      const pointerX = e.clientX - rect.left;
      const pointerY = e.clientY - rect.top;
      const stageX = (pointerX - curPan.x) / curZoom;
      const stageY = (pointerY - curPan.y) / curZoom;
      setPan({
        x: Math.round(pointerX - stageX * nextZoom),
        y: Math.round(pointerY - stageY * nextZoom),
      });
    }
    setZoom(nextZoom);
  }, []);

  const toggleWorkersForMission = useCallback((missionId: string) => {
    setExpandedWorkerMissionIds((prev) => {
      const next = new Set(prev);
      if (next.has(missionId)) next.delete(missionId);
      else next.add(missionId);
      return next;
    });
  }, []);

  const selectedDraftStep = useMemo<WorkflowDraftStep | null>(() => {
    if (!localDraft || !selectedNode?.stepId) return null;
    return localDraft.steps.find((s) => s.id === selectedNode.stepId) ?? null;
  }, [localDraft, selectedNode?.stepId]);

  const selectedWorker = selectedNode?.worker;
  const workerSteerText = selectedWorker ? steerDrafts[selectedWorker.id] ?? '' : '';
  const canSteerSelectedWorker = Boolean(
    selectedWorker && (selectedWorker.status === 'running' || selectedWorker.status === 'waiting') && onSteerWorker,
  );
  const canResumeSelectedWorker = Boolean(
    selectedWorker && (selectedWorker.status === 'interrupted' || selectedWorker.status === 'failed'),
  );

  const handleSteerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedWorker || !onSteerWorker) return;
    const text = workerSteerText.trim();
    if (!text) return;
    const ok = await onSteerWorker(selectedWorker.id, text);
    if (ok) {
      onClearSteerDraft(selectedWorker.id, workerSteerText);
    }
  };

  const handleQuoteScopeDigest = useCallback(() => {
    if (!effectiveScope || effectiveScope.kind !== 'live') return;
    const digest = effectiveScope.entries
      .map((e, idx) => `${idx + 1}. ${e.owner?.displayLabel ?? e.mission.leadAssistantId} · ${e.mission.title}：${e.summary}`)
      .join('\n');
    onQuoteToChief(
      `${effectiveScope.title}（${effectiveScope.completedCount}/${effectiveScope.totalCount}）`,
      digest,
    );
  }, [effectiveScope, onQuoteToChief]);

  const firstApproval = pendingApprovals[0] ?? null;
  const firstApprovalOwner = firstApproval
    ? assistantLookup.find((a) => matchesAssistantId(firstApproval.leadAssistantId, a))
    : undefined;

  const showChiefBanner = Boolean(
    !firstApproval
    && isDraftMode
    && localDraft?.source === 'chief'
    && dismissedChiefBannerId !== localDraft.id,
  );

  const selectedAssistantArtifactCount = selectedAssistant
    ? (artifactCountByAssistant?.get(selectedAssistant.id) ?? 0)
    : 0;

  const showHeader = Boolean(effectiveScope || firstApproval);

  return (
    <section className="sa2-canvas-shell sa2-canvas-shell--full" data-testid="sa-mission-canvas">
      {/* Docked Two-Tier Canvas Header: Zero collision with viewport or inspector, never clipped */}
      {showHeader && (
        <div className="sa2-mc-header" onMouseDown={(e) => e.stopPropagation()}>
          <div className="sa2-mc-header__bar">
            <div className="sa2-mc-header__left">
              {effectiveScope && (
                <div className="sa2-scope-picker" ref={scopeMenuRef}>
                  <button
                    type="button"
                    className={`sa2-scope-trigger ${scopeMenuOpen ? 'is-open' : ''}`}
                    data-testid="sa-canvas-scope-trigger"
                    aria-expanded={scopeMenuOpen}
                    aria-haspopup="listbox"
                    onClick={() => setScopeMenuOpen((v) => !v)}
                    title={`${effectiveScope.title} · ${effectiveScope.subtitle}`}
                  >
                    {effectiveScope.kind === 'draft' ? (
                      <Sparkles size={13} className="sa2-mc-scope-chip__icon" />
                    ) : (
                      <span
                        className={`sa2-mc-scope-dot sa2-mc-scope-dot--${
                          effectiveScope.runningCount > 0
                            ? 'is-running'
                            : effectiveScope.approvalCount > 0
                              ? 'is-warn'
                              : effectiveScope.failedCount > 0 && effectiveScope.completedCount === 0
                                ? 'is-danger'
                                : 'is-ok'
                        }`}
                      />
                    )}
                    <span className="sa2-scope-trigger__title">{effectiveScope.title}</span>
                    <span className="sa2-scope-trigger__meta">
                      {effectiveScope.kind === 'draft'
                        ? `${effectiveScope.totalCount} 步`
                        : effectiveScope.totalCount > 1
                          ? `${effectiveScope.completedCount}/${effectiveScope.totalCount}`
                          : effectiveScope.subtitle}
                    </span>
                    <ChevronDown size={13} className="sa2-scope-trigger__chev" />
                  </button>

                  {scopeMenuOpen && (
                    <div className="sa2-scope-menu" role="listbox" data-testid="sa-canvas-scope-menu">
                      <div className="sa2-scope-menu__list">
                        {scopes.map((scope) => {
                          const isCurrent = scope.id === effectiveScope.id;
                          const toneClass =
                            scope.kind === 'draft'
                              ? 'is-draft'
                              : scope.runningCount > 0
                                ? 'is-running'
                                : scope.approvalCount > 0
                                  ? 'is-warn'
                                  : scope.failedCount > 0 && scope.completedCount === 0
                                    ? 'is-danger'
                                    : 'is-ok';
                          return (
                            <button
                              key={scope.id}
                              type="button"
                              role="option"
                              aria-selected={isCurrent}
                              className={`sa2-scope-menu__item ${isCurrent ? 'is-active' : ''}`}
                              data-testid={`sa-canvas-scope-${scope.id}`}
                              onClick={() => {
                                setActiveScopeId(scope.id);
                                setScopeMenuOpen(false);
                              }}
                            >
                              <span className="sa2-scope-menu__item-main">
                                {scope.kind === 'draft' ? (
                                  <Sparkles size={12} className="sa2-mc-scope-chip__icon" />
                                ) : (
                                  <span className={`sa2-mc-scope-dot sa2-mc-scope-dot--${toneClass}`} />
                                )}
                                <span className="sa2-scope-menu__item-title">{scope.title}</span>
                              </span>
                              <span className="sa2-scope-menu__item-meta">
                                {scope.kind === 'draft'
                                  ? `${scope.totalCount}步草案`
                                  : scope.totalCount > 1
                                    ? `${scope.completedCount}/${scope.totalCount}`
                                    : scope.subtitle}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                      <div className="sa2-scope-menu__foot">
                        <button
                          type="button"
                          className="sa2-scope-menu__list-btn"
                          onClick={() => {
                            setScopeMenuOpen(false);
                            onViewModeChange('list');
                          }}
                        >
                          <List size={13} />
                          <span>查看全部历史任务列表</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="sa2-mc-header__right">
              {isDraftMode && localDraft && (
                <div className="sa2-mc-draft-actions">
                  <button
                    type="button"
                    className="sa2-mc-header-btn sa2-mc-header-btn--danger"
                    data-testid="sa-draft-discard-btn"
                    disabled={busyAction === `draft-discard:${localDraft.id}`}
                    onClick={() => void handleDiscardDraft()}
                  >
                    <Trash2 size={13} />
                    <span>丢弃</span>
                  </button>
                  <button
                    type="button"
                    className="sa2-mc-header-btn sa2-mc-header-btn--primary"
                    data-testid="sa-draft-launch-btn"
                    disabled={
                      busyAction === `draft-launch:${localDraft.id}`
                      || localDraft.steps.length === 0
                      || !localDraft.title.trim()
                    }
                    onClick={() => void handleLaunchDraft()}
                  >
                    <Play size={12} />
                    <span>
                      {busyAction === `draft-launch:${localDraft.id}`
                        ? '启动中…'
                        : `启动（${localDraft.steps.length} 步）`}
                    </span>
                  </button>
                </div>
              )}

              {!isDraftMode && !firstApproval && effectiveScope && effectiveScope.entries.length >= 2 && (
                <button
                  type="button"
                  className="sa2-mc-header-btn"
                  onClick={handleQuoteScopeDigest}
                >
                  <Quote size={13} />
                  <span>汇总引用给 Super Agent</span>
                </button>
              )}
            </div>
          </div>

          {/* Secondary Draft Metadata Strip: Cleanly separated from Scope Switcher */}
          {isDraftMode && localDraft && (
            <div className="sa2-mc-draft-bar" data-testid="sa-canvas-draft-dock">
              <label className="sa2-mc-draft-field sa2-mc-draft-field--title">
                <span className="sa2-mc-draft-field__label">规划名称</span>
                <input
                  type="text"
                  className="sa2-mc-hud-title-input"
                  value={localDraft.title}
                  placeholder="输入协作规划名称…"
                  data-testid="sa-draft-title-input"
                  onChange={(e) => mutateDraft((prev) => ({ ...prev, title: e.target.value }))}
                />
              </label>

              <label className="sa2-mc-draft-field sa2-mc-draft-field--repo">
                <FolderGit2 size={13} className="sa2-mc-draft-field__icon" aria-hidden="true" />
                <select
                  className="sa2-mc-hud-repo-select"
                  aria-label="目标项目"
                  value={localDraft.projectWorkspaceId ?? ''}
                  onChange={(e) => {
                    const repo = projectRepos.find((r) => r.id === e.target.value);
                    mutateDraft((prev) => ({
                      ...prev,
                      projectWorkspaceId: repo?.id ?? null,
                      workspacePath: repo?.rootPath ?? prev.workspacePath ?? null,
                    }));
                  }}
                >
                  <option value="">不绑定项目</option>
                  {projectRepos.map((repo) => (
                    <option key={repo.id} value={repo.id}>
                      {repo.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          {showChiefBanner && localDraft && (
            <div className="sa2-mc-chief-banner" data-testid="sa-canvas-draft-banner">
              <span className="sa2-mc-chief-banner__main">
                <Sparkles size={12} />
                <span>Super Agent 推送了规划草案，可在画布中微调步骤后一键启动</span>
              </span>
              <button
                type="button"
                className="sa2-icon-btn"
                onClick={() => setDismissedChiefBannerId(localDraft.id)}
                aria-label="收起提示"
              >
                <X size={12} />
              </button>
            </div>
          )}

          {/* Pending Approvals Docked Bar */}
          {firstApproval && (
            <div
              className="sa2-mc-approval-bar"
              data-testid="sa-approvals-section"
              data-approval-id={firstApproval.id}
            >
              <div className="sa2-mc-approval-bar__info">
                <span className="sa2-mc-status-dot sa2-mc-status-dot--warn" />
                <span className="sa2-mc-hud-approval__count">{pendingApprovals.length} 待拍板</span>
                <span className="sa2-mc-hud-approval__title" title={firstApproval.title}>
                  {firstApprovalOwner ? `${firstApprovalOwner.displayLabel} · ` : ''}
                  {firstApproval.title}
                </span>
              </div>
              <div className="sa2-mc-hud-approval__actions" data-testid={`sa-approval-card-${firstApproval.id}`}>
                {onOpenPreviewForMission && (
                  <button
                    type="button"
                    className="sa2-ghost-btn"
                    onClick={() => onOpenPreviewForMission(firstApproval.missionId, firstApproval.id)}
                  >
                    <Eye size={12} />
                    <span>产物</span>
                  </button>
                )}
                <button
                  type="button"
                  className="sa2-ghost-btn sa2-ghost-btn--danger"
                  data-testid="sa-canvas-approval-reject"
                  disabled={busyAction === 'resolveApprovals'}
                  onClick={() => onApproveSingle(firstApproval, 'reject')}
                >
                  丢弃
                </button>
                <Button
                  type="button"
                  variant="primary"
                  size="xs"
                  data-testid="sa-canvas-approval-approve"
                  disabled={busyAction === 'resolveApprovals'}
                  onClick={() => onApproveSingle(firstApproval, 'approve')}
                >
                  <Check size={12} />
                  <span>{firstApproval.kind === 'merge_worktree' ? '合并' : '批准'}</span>
                </Button>
                {pendingApprovals.length > 1 && onApproveAll && (
                  <button
                    type="button"
                    className="sa2-ghost-btn sa2-ghost-btn--accent"
                    disabled={busyAction === 'resolveApprovals'}
                    onClick={() => onApproveAll(pendingApprovals)}
                  >
                    全批
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      <div
        ref={viewportRef}
        className={`sa2-mc-viewport ${connecting?.moved ? 'is-connecting' : ''}`}
        style={{
          backgroundPosition: `${pan.x}px ${pan.y}px`,
          backgroundSize: `${Math.round(22 * zoom)}px ${Math.round(22 * zoom)}px`,
        }}
        onMouseDown={handleCanvasMouseDown}
        onDoubleClick={handleCanvasDoubleClick}
        onWheel={handleWheel}
      >

        {/* Empty State or Live/Draft World Stage */}
        {!effectiveScope ? (
          <div className="sa2-mc-empty" data-testid="sa-canvas-empty">
            <div className="sa2-mc-empty__head">
              <Workflow size={20} />
              <div>
                <h4>作战画布就绪</h4>
                <p>从底部直接把助理拖到画布上建卡，或在左侧让 Super Agent 帮你起规划图。</p>
              </div>
            </div>
            <div className="sa2-mc-empty__templates">
              <button type="button" className="sa2-mc-tpl-card" onClick={() => void handleCreateDraft('implement_review')}>
                <strong>实现 + 独立挑刺</strong>
                <span>2 步自动接力</span>
              </button>
              <button type="button" className="sa2-mc-tpl-card" onClick={() => void handleCreateDraft('parallel_race')}>
                <strong>多模型赛马</strong>
                <span>多路并行对比</span>
              </button>
              <button type="button" className="sa2-mc-tpl-card" onClick={() => void handleCreateDraft('three_stage_relay')}>
                <strong>三段接力</strong>
                <span>调研 → 实现 → 验收</span>
              </button>
              <button type="button" className="sa2-mc-tpl-card" onClick={() => void handleCreateDraft('blank')}>
                <strong>+ 空白规划</strong>
                <span>自由拖放编排</span>
              </button>
            </div>
          </div>
        ) : (
          <div
            ref={stageRef}
            className="sa2-mc-stage"
            style={{
              width: `${graph.width}px`,
              height: `${graph.height}px`,
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
            }}
          >
            {/* Parallel Group Boxes */}
            {graph.groups.map((grp) => (
              <div
                key={grp.id}
                className="sa2-mc-group-box"
                style={{
                  left: `${grp.x}px`,
                  top: `${grp.y}px`,
                  width: `${grp.width}px`,
                  height: `${grp.height}px`,
                }}
              >
                <span className="sa2-mc-group-box__label">{grp.label}</span>
              </div>
            ))}

            {/* SVG Edges Layer */}
            <svg
              className="sa2-mc-edges"
              width={graph.width}
              height={graph.height}
              viewBox={`0 0 ${graph.width} ${graph.height}`}
            >
              {graph.edges.map((edge) => {
                const isSpliceTarget = Boolean(dockDrag?.moved && dockDrag.hoverEdgeId === edge.id);
                return (
                  <path
                    key={edge.id}
                    ref={(el) => {
                      if (el) edgePathElMapRef.current.set(edge.id, el);
                      else edgePathElMapRef.current.delete(edge.id);
                    }}
                    d={edge.path}
                    className={`sa2-mc-edge sa2-mc-edge--${edge.tone} ${edge.animated ? 'is-animated' : ''} ${edge.dashed ? 'is-dashed' : ''} ${isSpliceTarget ? 'is-splice-target' : ''}`}
                  />
                );
              })}
              {connecting?.moved && (
                <path
                  d={buildBezierPath(connecting.startX, connecting.startY, connecting.curX, connecting.curY).path}
                  className="sa2-mc-edge sa2-mc-edge--draft is-dashed is-rubber"
                />
              )}
            </svg>

            {/* Splice Indicator Pill when dragging assistant onto an edge */}
            {dockDrag?.moved && dockDrag.hoverEdgeId && (() => {
              const targetEdge = graph.edges.find((e) => e.id === dockDrag.hoverEdgeId);
              if (!targetEdge) return null;
              return (
                <div
                  className="sa2-mc-splice-badge"
                  style={{ left: `${targetEdge.midX}px`, top: `${targetEdge.midY}px` }}
                >
                  ＋ 松手插队：{dockDrag.assistant.displayLabel}
                </div>
              );
            })()}

            {/* Removable Edge Buttons (Draft mode) */}
            {isDraftMode && !dockDrag?.moved && graph.edges.map((edge) =>
              edge.removable && edge.fromStepId && edge.toStepId ? (
                <button
                  key={`del:${edge.id}`}
                  ref={(el) => {
                    if (el) edgeDelElMapRef.current.set(edge.id, el);
                    else edgeDelElMapRef.current.delete(edge.id);
                  }}
                  type="button"
                  className="sa2-mc-edge-del"
                  style={{ left: `${edge.midX}px`, top: `${edge.midY}px` }}
                  title="断开此依赖连线"
                  aria-label="断开此依赖连线"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRemoveDraftEdge(edge.fromStepId!, edge.toStepId!);
                  }}
                >
                  <X size={10} />
                </button>
              ) : null,
            )}

            {/* HTML Nodes Layer (GPU 60fps Draggable!) */}
            {graph.nodes.map((node) => {
              const isSelected = selectedNode?.id === node.id;
              const isDropTarget = Boolean(dockDrag?.moved && node.stepId && dockDrag.hoverStepId === node.stepId);
              const isConnectTarget = Boolean(connecting?.moved && node.stepId && connecting.targetStepId === node.stepId);
              const matchesTeamFilter =
                !selectedAssistant
                || node.kind === 'synthesis'
                || matchesAssistantId(node.assistantId, selectedAssistant)
                || (node.mission && matchesAssistantId(node.mission.leadAssistantId, selectedAssistant));
              const isDimmed = Boolean(selectedAssistant && !matchesTeamFilter && !isDraftMode);

              return (
                <div
                  key={node.id}
                  ref={(el) => {
                    if (el) nodeElMapRef.current.set(node.id, el);
                    else nodeElMapRef.current.delete(node.id);
                  }}
                  role="button"
                  tabIndex={0}
                  data-testid={`sa-mc-node-${node.id}`}
                  data-draft-step-id={node.stepId}
                  className={`sa2-mc-node sa2-mc-node--${node.kind} sa2-mc-node--tone-${node.tone} ${isSelected ? 'is-selected' : ''} ${isDimmed ? 'is-dimmed' : ''} ${isDropTarget ? 'is-drop-target' : ''} ${isConnectTarget ? 'is-connect-target' : ''}`}
                  style={{
                    left: `${node.x}px`,
                    top: `${node.y}px`,
                    width: `${node.width}px`,
                    height: `${node.height}px`,
                  }}
                  onMouseDown={(e) => {
                    if (e.button !== 0 || !effectiveScope) return;
                    if ((e.target as HTMLElement).closest('.sa2-mc-port, .sa2-mc-node-chip')) {
                      return;
                    }
                    e.stopPropagation();
                    setQuickPick(null);
                    setScopeMenuOpen(false);
                    nodeDragRef.current = {
                      scopeId: effectiveScope.id,
                      nodeId: node.id,
                      startX: e.clientX,
                      startY: e.clientY,
                      origX: node.x,
                      origY: node.y,
                      dx: 0,
                      dy: 0,
                      moved: false,
                      rafId: null,
                    };
                  }}
                  onClick={() => {
                    if (suppressNodeClickRef.current) return;
                    if (node.kind === 'synthesis') {
                      handleQuoteScopeDigest();
                      return;
                    }
                    setSelectedNodeId(node.id);
                    if (followUpParentId && node.mission?.id !== followUpParentId) {
                      setFollowUpParentId(null);
                    }
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    if (node.kind === 'mission' && node.mission) {
                      onOpenLiveTarget({ type: 'mission', missionId: node.mission.id });
                    } else if (node.kind === 'worker' && node.worker) {
                      onOpenLiveTarget({ type: 'worker', workerId: node.worker.id });
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedNodeId(node.id);
                    }
                  }}
                >
                  {node.kind === 'draft_step' && (
                    <span className="sa2-mc-port sa2-mc-port--in" aria-hidden="true" />
                  )}

                  <div className="sa2-mc-node__head">
                    <span className="sa2-mc-node__owner">
                      {node.kind === 'approval' ? (
                        <ShieldAlert size={13} />
                      ) : node.kind === 'worker' ? (
                        <GitBranch size={13} />
                      ) : node.kind === 'synthesis' ? (
                        <Sparkles size={13} />
                      ) : node.assistant ? (
                        <AssistantAvatar
                          size={18}
                          presetId={node.assistant.avatarPresetId}
                          emoji={node.assistant.avatarEmoji}
                          stableKey={node.assistant.id}
                          name={node.assistant.name}
                        />
                      ) : null}
                      <span className="sa2-mc-node__owner-name">{node.ownerName}</span>
                      {node.engineLabel && (
                        <span className="sa2-mc-node__engine">{node.engineLabel}</span>
                      )}
                    </span>
                    <span className={`sa2-mc-status-badge sa2-mc-status-badge--${node.tone}`}>
                      <span className={`sa2-mc-status-dot sa2-mc-status-dot--${node.tone}`} />
                      {isDropTarget ? '松手换人' : node.statusLabel}
                    </span>
                  </div>

                  <div className="sa2-mc-node__title" title={node.title}>
                    {node.title}
                  </div>
                  <div className="sa2-mc-node__sub" title={node.subtitle}>
                    {node.delegation?.progress && node.tone === 'running'
                      ? <DelegationProgressLine progress={node.delegation.progress} compact />
                      : node.subtitle}
                  </div>

                  <div className="sa2-mc-node__chips">
                    {Boolean(node.artifactCount && node.artifactCount > 0) && node.mission && (
                      <button
                        type="button"
                        className="sa2-mc-node-chip"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenPreviewForMission?.(node.mission!.id);
                        }}
                      >
                        <Eye size={10} />
                        <span>{node.artifactCount} 产物</span>
                      </button>
                    )}
                    {Boolean(node.workerCount && node.workerCount > 0) && node.mission && (
                      <button
                        type="button"
                        className={`sa2-mc-node-chip ${node.workersExpanded ? 'is-active' : ''}`}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleWorkersForMission(node.mission!.id);
                        }}
                        title={node.workersExpanded ? '收起子执行器' : '展开子执行器详情'}
                      >
                        <Layers size={10} />
                        <span>{node.workerCount} 子执行器</span>
                        {node.workersExpanded ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
                      </button>
                    )}
                  </div>

                  {node.kind === 'draft_step' && node.stepId && (
                    <button
                      type="button"
                      className="sa2-mc-port sa2-mc-port--out-plus"
                      data-testid={`sa-mc-append-${node.stepId}`}
                      title="单击快速接下游，按住拖线连节点或拖到空白选助理"
                      aria-label="接下游或拖出依赖连线"
                      onMouseDown={(e) => {
                        if (e.button !== 0) return;
                        e.stopPropagation();
                        setQuickPick(null);
                        setConnecting({
                          fromStepId: node.stepId!,
                          startClientX: e.clientX,
                          startClientY: e.clientY,
                          startX: node.x + node.width,
                          startY: node.y + node.height / 2,
                          curX: node.x + node.width + 20,
                          curY: node.y + node.height / 2,
                          moved: false,
                          targetStepId: null,
                        });
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (suppressPortClickRef.current) return;
                        handleAddDraftStep(node.stepId);
                      }}
                    >
                      <Plus size={11} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* n8n-style Drop-on-Empty Quick-Pick Assistant Menu */}
        {quickPick && isDraftMode && (
          <div
            className="sa2-mc-quick-pick"
            data-testid="sa-canvas-quick-pick"
            style={{ left: `${quickPick.vpX}px`, top: `${quickPick.vpY}px` }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="sa2-mc-quick-pick__head">
              <span>选择下游承接助理</span>
              <button
                type="button"
                className="sa2-icon-btn"
                onClick={() => setQuickPick(null)}
                aria-label="取消"
              >
                <X size={11} />
              </button>
            </div>
            <div className="sa2-mc-quick-pick__list">
              {assistants.map((assistant) => (
                <button
                  key={assistant.id}
                  type="button"
                  className="sa2-mc-quick-pick__item"
                  onClick={() => {
                    handleAddDraftStep(quickPick.fromStepId, {
                      assistantId: assistant.id,
                      position: { x: quickPick.stageX, y: quickPick.stageY - NODE_H / 2 },
                    });
                    setQuickPick(null);
                  }}
                >
                  <AssistantAvatar
                    size={18}
                    presetId={assistant.avatarPresetId}
                    emoji={assistant.avatarEmoji}
                    stableKey={assistant.id}
                    name={assistant.name}
                  />
                  <span className="sa2-mc-quick-pick__name">{assistant.displayLabel}</span>
                  <span className="sa2-mc-quick-pick__engine">{assistant.engineLabel}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Right Floating Node Inspector (positioned below top-right HUD, never collides) */}
        {isDraftMode && localDraft && selectedDraftStep && (
          <aside
            className="sa2-mc-inspector"
            data-testid="sa-draft-step-editor"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="sa2-mc-inspector__head">
              <div className="sa2-mc-inspector__title">
                <span className="sa2-mc-status-dot sa2-mc-status-dot--draft" />
                <strong>编辑步骤</strong>
              </div>
              <button
                type="button"
                className="sa2-icon-btn"
                onClick={() => setSelectedNodeId(null)}
                aria-label="关闭步骤编辑"
              >
                <X size={13} />
              </button>
            </div>

            <div className="sa2-mc-inspector__field">
              <label>承接助理（也可从底栏直接拖头像到卡片上）</label>
              <select
                className="sa2-mc-select"
                aria-label="承接助理"
                data-testid="sa-draft-step-assistant"
                value={
                  assistants.find((a) => matchesAssistantId(selectedDraftStep.leadAssistantId, a))?.id
                  ?? selectedDraftStep.leadAssistantId
                }
                onChange={(e) => {
                  const nextLead = e.target.value;
                  mutateDraft((prev) => ({
                    ...prev,
                    steps: prev.steps.map((s) =>
                      s.id === selectedDraftStep.id ? { ...s, leadAssistantId: nextLead } : s,
                    ),
                  }));
                }}
              >
                {assistants.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.displayLabel}（{a.engineLabel}）
                  </option>
                ))}
                {!assistants.some((a) => matchesAssistantId(selectedDraftStep.leadAssistantId, a)) && (
                  <option value={selectedDraftStep.leadAssistantId}>
                    {selectedDraftStep.leadAssistantId}
                  </option>
                )}
              </select>
            </div>

            <div className="sa2-mc-inspector__field">
              <label>步骤标题</label>
              <input
                type="text"
                className="sa2-mc-input"
                value={selectedDraftStep.title}
                placeholder="步骤标题"
                data-testid="sa-draft-step-title"
                onChange={(e) => {
                  const val = e.target.value;
                  mutateDraft((prev) => ({
                    ...prev,
                    steps: prev.steps.map((s) =>
                      s.id === selectedDraftStep.id ? { ...s, title: val } : s,
                    ),
                  }));
                }}
              />
            </div>

            <div className="sa2-mc-inspector__field">
              <label>任务要求 / Prompt</label>
              <textarea
                className="sa2-mc-textarea"
                value={selectedDraftStep.summary}
                placeholder="给这位助理的具体任务要求…"
                data-testid="sa-draft-step-summary"
                onChange={(e) => {
                  const val = e.target.value;
                  mutateDraft((prev) => ({
                    ...prev,
                    steps: prev.steps.map((s) =>
                      s.id === selectedDraftStep.id ? { ...s, summary: val } : s,
                    ),
                  }));
                }}
              />
            </div>

            <div className="sa2-mc-inspector__field">
              <label>验收标准（可选）</label>
              <input
                type="text"
                className="sa2-mc-input"
                value={selectedDraftStep.doneMeans ?? ''}
                placeholder="什么算完成"
                onChange={(e) => {
                  const val = e.target.value;
                  mutateDraft((prev) => ({
                    ...prev,
                    steps: prev.steps.map((s) =>
                      s.id === selectedDraftStep.id ? { ...s, doneMeans: val } : s,
                    ),
                  }));
                }}
              />
            </div>

            <ExecutionSettings value={selectedDraftStep} onPatch={(patch) => mutateDraft((prev) => ({
              ...prev,
              steps: prev.steps.map((step) => step.id === selectedDraftStep.id ? { ...step, ...patch } : step),
            }))} />

            <div className="sa2-mc-inspector__row-between">
              <label className="sa2-mc-readonly-toggle">
                <input
                  type="checkbox"
                  checked={Boolean(selectedDraftStep.readonly)}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    mutateDraft((prev) => ({
                      ...prev,
                      steps: prev.steps.map((s) =>
                        s.id === selectedDraftStep.id ? { ...s, readonly: checked } : s,
                      ),
                    }));
                  }}
                />
                <span>仅只读调研</span>
              </label>
            </div>

            <div className="sa2-mc-inspector__foot">
              <button
                type="button"
                className="sa2-ghost-btn sa2-ghost-btn--accent"
                onClick={() => handleAddDraftStep(selectedDraftStep.id)}
              >
                <ArrowRight size={11} />
                <span>接下游</span>
              </button>
              <button
                type="button"
                className="sa2-ghost-btn sa2-ghost-btn--danger"
                onClick={() => handleDeleteDraftStep(selectedDraftStep.id)}
                title="删除该步骤"
              >
                <Trash2 size={11} />
                <span>删除</span>
              </button>
            </div>
          </aside>
        )}

        {!isDraftMode && selectedNode && selectedNode.kind !== 'synthesis' && (
          <aside
            className="sa2-mc-inspector"
            data-testid="sa-canvas-live-inspector"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="sa2-mc-inspector__head">
              <div className="sa2-mc-inspector__title">
                <span className={`sa2-mc-status-dot sa2-mc-status-dot--${selectedNode.tone}`} />
                <strong title={selectedNode.title}>{selectedNode.title}</strong>
              </div>
              <button
                type="button"
                className="sa2-icon-btn"
                onClick={() => {
                  setSelectedNodeId(null);
                  setFollowUpParentId(null);
                }}
                aria-label="关闭节点详情"
              >
                <X size={13} />
              </button>
            </div>

            <div className="sa2-mc-inspector__meta">
              <span className="sa2-engine-chip">{selectedNode.ownerName}</span>
              <span className={`sa2-mc-status-badge sa2-mc-status-badge--${selectedNode.tone}`}>
                {selectedNode.statusLabel}
              </span>
            </div>

            <p className="sa2-mc-inspector__desc">{selectedNode.subtitle}</p>
            {selectedNode.delegation?.progress && <DelegationProgressLine progress={selectedNode.delegation.progress} />}
            {selectedNode.mission && (selectedNode.kind === 'mission' || selectedNode.kind === 'worker') && (
              <MissionExecutionSettings mission={selectedNode.mission} delegation={selectedNode.delegation}
                worker={selectedWorker ?? effectiveScope?.entries.find((e) => e.mission.id === selectedNode.mission?.id)?.workers[0]}
                onConfigure={onConfigureDispatch}
              />
            )}

            <div className="sa2-mc-inspector__actions">
              {selectedNode.mission && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid="sa-mc-open-live-btn"
                    onClick={() =>
                      selectedNode.worker
                        ? onOpenLiveTarget({ type: 'worker', workerId: selectedNode.worker.id })
                        : onOpenLiveTarget({ type: 'mission', missionId: selectedNode.mission!.id })
                    }
                  >
                    <MessageSquare size={11} />
                    看现场
                  </Button>
                  {onOpenPreviewForMission && Boolean(selectedNode.artifactCount && selectedNode.artifactCount > 0) && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      data-testid="sa-mc-open-preview-btn"
                      onClick={() => onOpenPreviewForMission(selectedNode.mission!.id, selectedNode.approval?.id)}
                    >
                      <Eye size={11} />
                      看产物
                    </Button>
                  )}
                  {selectedNode.kind === 'mission' && onDispatchFollowUp && (
                    <button
                      type="button"
                      className="sa2-ghost-btn sa2-ghost-btn--accent"
                      data-testid="sa-mc-followup-btn"
                      onClick={() =>
                        followUpParentId === selectedNode.mission!.id
                          ? setFollowUpParentId(null)
                          : handleStartFollowUp(selectedNode.mission!)
                      }
                    >
                      <Plus size={11} />
                      <span>追加下游接力</span>
                    </button>
                  )}
                  {(selectedNode.tone === 'running' || selectedNode.mission.status === 'planned') && onCancelMission && (
                    <button
                      type="button"
                      className="sa2-ghost-btn sa2-ghost-btn--danger"
                      disabled={busyAction === `cancel:${selectedNode.mission.id}`}
                      onClick={() => onCancelMission(selectedNode.mission!.id)}
                    >
                      <Square size={11} />
                      中止
                    </button>
                  )}
                  {(selectedNode.tone === 'danger' || selectedNode.mission.status === 'interrupted') && onRetryMission && (
                    <button
                      type="button"
                      className="sa2-ghost-btn sa2-ghost-btn--accent"
                      disabled={busyAction === 'dispatch'}
                      onClick={() => onRetryMission(selectedNode.mission!)}
                    >
                      <RotateCcw size={11} />
                      重试
                    </button>
                  )}
                </>
              )}

              {canResumeSelectedWorker && selectedWorker && (
                <Button
                  type="button"
                  variant="primary"
                  size="xs"
                  disabled={busyAction === `resume:${selectedWorker.id}`}
                  onClick={() => onResumeWorker(selectedWorker.id)}
                >
                  <RotateCcw size={11} />
                  恢复执行
                </Button>
              )}

              {selectedNode.approval && selectedNode.approval.status === 'pending' && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={busyAction === 'resolveApprovals'}
                    onClick={() => onApproveSingle(selectedNode.approval!, 'reject')}
                  >
                    丢弃
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="xs"
                    disabled={busyAction === 'resolveApprovals'}
                    onClick={() => onApproveSingle(selectedNode.approval!, 'approve')}
                  >
                    <Check size={11} />
                    {selectedNode.approval.kind === 'merge_worktree' ? '合并分支' : '确认采纳'}
                  </Button>
                </>
              )}

              <button
                type="button"
                className="sa2-ghost-btn"
                onClick={() =>
                  onQuoteToChief(
                    `任务节点：${selectedNode.title}`,
                    `${selectedNode.title}\n${selectedNode.subtitle}`,
                  )
                }
              >
                <Quote size={11} />
                引用给 Super Agent
              </button>
            </div>

            {selectedNode.kind === 'mission' && selectedNode.mission && followUpParentId === selectedNode.mission.id && (
              <form
                className="sa2-mc-followup-form sa2-mc-followup-form--stack"
                data-testid="sa-mc-followup-form"
                onSubmit={(e) => void handleSubmitFollowUp(e, selectedNode.mission!)}
              >
                <select
                  className="sa2-mc-select"
                  aria-label="下游接力助理"
                  value={followUpAssistantId}
                  onChange={(e) => setFollowUpAssistantId(e.target.value)}
                >
                  {assistants.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.displayLabel}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  className="sa2-mc-input"
                  value={followUpTitle}
                  onChange={(e) => setFollowUpTitle(e.target.value)}
                  placeholder="下游任务标题…"
                />
                <input
                  type="text"
                  className="sa2-mc-input"
                  value={followUpSummary}
                  onChange={(e) => setFollowUpSummary(e.target.value)}
                  placeholder="下游执行要求…"
                />
                <ExecutionSettings value={followUpExecution}
                  onPatch={(patch) => setFollowUpExecution((prev) => ({ ...prev, ...patch }))}
                />
                <div className="sa2-mc-inspector__row-between">
                  <label className="sa2-mc-readonly-toggle">
                    <input
                      type="checkbox"
                      checked={followUpReadonly}
                      onChange={(e) => setFollowUpReadonly(e.target.checked)}
                    />
                    <span>仅只读</span>
                  </label>
                  <Button
                    type="submit"
                    variant="primary"
                    size="xs"
                    loading={busyAction === 'dispatch'}
                    disabled={!followUpTitle.trim() || !followUpAssistantId}
                  >
                    <Send size={11} />
                    挂载接力
                  </Button>
                </div>
              </form>
            )}

            {canSteerSelectedWorker && selectedWorker && (
              <form className="sa2-steer-form" onSubmit={(e) => void handleSteerSubmit(e)}>
                <input
                  type="text"
                  value={workerSteerText}
                  onChange={(e) => onSteerDraftChange(selectedWorker.id, e.target.value)}
                  placeholder={`向 ${selectedWorker.roleName} 发纠偏指令…`}
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="xs"
                  disabled={!workerSteerText.trim() || busyAction === `steer:${selectedWorker.id}`}
                >
                  <ArrowUp size={11} />
                  纠偏
                </Button>
              </form>
            )}
          </aside>
        )}

        {/* Bottom Flex HUD Row: Left = Compact Camera Controls, Center/Right = Draggable Team Dock (guaranteed zero overlap!) */}
        <div className="sa2-mc-bottom-row">
          <div
            className="sa2-mc-hud sa2-mc-hud--camera"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="sa2-hud-btn"
              onClick={() => setZoom((z) => Math.max(MIN_ZOOM, Math.round((z - 0.1) * 100) / 100))}
              title="缩小画布"
              aria-label="缩小画布"
            >
              <Minus size={13} />
            </button>
            <span className="sa2-hud-zoom-val">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              className="sa2-hud-btn"
              onClick={() => setZoom((z) => Math.min(MAX_ZOOM, Math.round((z + 0.1) * 100) / 100))}
              title="放大画布"
              aria-label="放大画布"
            >
              <Plus size={13} />
            </button>
            <span className="sa2-hud-sep" />
            <button
              type="button"
              className="sa2-hud-btn"
              onClick={handleFitView}
              title="居中适应"
              aria-label="居中适应"
            >
              <Maximize2 size={13} />
            </button>
            <button
              type="button"
              className="sa2-hud-btn"
              data-testid="sa-canvas-auto-layout-btn"
              onClick={handleAutoLayout}
              title="一键自动整理排版"
              aria-label="一键自动整理排版"
            >
              <LayoutGrid size={13} />
            </button>
          </div>

          {assistants.length > 0 && (
            <div
              className="sa2-mc-hud sa2-mc-hud--team-dock"
              data-testid="sa-team-presence-strip"
              onMouseDown={(e) => e.stopPropagation()}
            >
              {selectedAssistant && (
                <div className="sa2-mc-dock-selected-bar">
                  <span>已选 {selectedAssistant.displayLabel}</span>
                  <button
                    type="button"
                    className="sa2-ghost-btn"
                    data-testid="sa-team-presence-live-btn"
                    onClick={() => onOpenLiveTarget({ type: 'assistant', assistantId: selectedAssistant.id })}
                  >
                    <MessageSquare size={10} />
                    <span>看现场</span>
                  </button>
                  {onOpenPreviewForAssistant && selectedAssistantArtifactCount > 0 && (
                    <button
                      type="button"
                      className="sa2-ghost-btn"
                      data-testid="sa-team-presence-preview-btn"
                      onClick={() => onOpenPreviewForAssistant(selectedAssistant.id)}
                    >
                      <Eye size={10} />
                      <span>看产物 ({selectedAssistantArtifactCount})</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="sa2-icon-btn"
                    onClick={() => onSelectAssistant?.(null)}
                    aria-label="取消筛选"
                  >
                    <X size={10} />
                  </button>
                </div>
              )}

              <div className="sa2-mc-team-dock__row">
                <span className="sa2-mc-team-dock__label" title="把助理拖到画布建卡、拖到卡片换人或拖到连线插队">
                  拖人上桌
                </span>
                <div className="sa2-mc-team-dock__chips">
                  {assistants.map((assistant) => {
                    const isSelected = selectedAssistant?.id === assistant.id;
                    const statusTone = assistant.status;
                    return (
                      <button
                        key={assistant.id}
                        type="button"
                        className={`sa2-mc-dock-chip ${isSelected ? 'is-selected' : ''}`}
                        data-testid={`sa-team-presence-${assistant.id}`}
                        title={`拖到画布建卡 / 拖到卡片换人 / 拖到连线插队；单击筛选 ${assistant.displayLabel}（${assistant.engineLabel}）`}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return;
                          e.stopPropagation();
                          setDockDrag({
                            assistant,
                            startX: e.clientX,
                            startY: e.clientY,
                            curX: e.clientX,
                            curY: e.clientY,
                            moved: false,
                            hoverStepId: null,
                            hoverEdgeId: null,
                            inCanvas: false,
                          });
                        }}
                        onClick={() => {
                          if (suppressDockClickRef.current) return;
                          onSelectAssistant?.(isSelected ? null : assistant.id);
                        }}
                      >
                        <AssistantAvatar
                          size={18}
                          presetId={assistant.avatarPresetId}
                          emoji={assistant.avatarEmoji}
                          stableKey={assistant.id}
                          name={assistant.name}
                        />
                        <span className="sa2-mc-dock-chip__name">{assistant.displayLabel}</span>
                        <span className={`sa2-mc-status-dot sa2-mc-status-dot--${statusTone}`} />
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Floating Drag Ghost when dragging an assistant from the bottom Dock */}
      {dockDrag?.moved && (
        <div
          className="sa2-mc-drag-ghost"
          style={{ left: `${dockDrag.curX}px`, top: `${dockDrag.curY}px` }}
        >
          <AssistantAvatar
            size={18}
            presetId={dockDrag.assistant.avatarPresetId}
            emoji={dockDrag.assistant.avatarEmoji}
            stableKey={dockDrag.assistant.id}
            name={dockDrag.assistant.name}
          />
          <span>{dockDrag.assistant.displayLabel}</span>
          <span className="sa2-mc-drag-ghost__hint">
            {dockDrag.hoverStepId
              ? '松手换人'
              : dockDrag.hoverEdgeId
                ? '松手插队'
                : dockDrag.inCanvas
                  ? '松手建卡'
                  : '拖到画布'}
          </span>
        </div>
      )}
    </section>
  );
};

export default SuperAgentMissionCanvas;
