import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  GitBranch,
  Layers,
  List,
  Maximize2,
  MessageSquare,
  Minimize2,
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
  MissionRecord,
  UpsertWorkflowDraftRequest,
  WorkflowDraftRecord,
  WorkflowDraftStep,
} from '@/core/super-agent';
import type { ProjectRepoOption } from './DispatchMissionModal';
import {
  matchesAssistantId,
  type AssistantViewItem,
  type LiveTarget,
} from './superAgentViewModel';
import {
  buildBezierPath,
  buildMissionCanvasGraph,
  wouldCreateStepCycle,
  type CanvasGraphNode,
  type CanvasScope,
} from './superAgentMissionCanvasLayout';

export type DraftTemplateKind = 'blank' | 'implement_review' | 'parallel_race' | 'three_stage_relay';

export interface SuperAgentMissionCanvasProps {
  scopes: CanvasScope[];
  assistants: AssistantViewItem[];
  assistantLookup: AssistantViewItem[];
  projectRepos: ProjectRepoOption[];
  selectedAssistant?: AssistantViewItem;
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
  onDispatchFollowUp?: (request: DispatchMissionRequest) => Promise<void>;
  onUpsertWorkflowDraft?: (request: UpsertWorkflowDraftRequest) => Promise<WorkflowDraftRecord>;
  onDiscardWorkflowDraft?: (draftId: string) => Promise<boolean>;
  onLaunchWorkflowDraft?: (draftId: string) => Promise<{ workflowId: string } | undefined>;
}

const MIN_ZOOM = 0.55;
const MAX_ZOOM = 1.45;

function makeStepId(): string {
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

function buildTemplateDraft(
  kind: DraftTemplateKind,
  assistants: AssistantViewItem[],
  defaultRepo?: ProjectRepoOption,
): UpsertWorkflowDraftRequest {
  const firstId = pickAssistant(assistants, 0);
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

  return {
    ...base,
    title: '新协作规划',
    summary: '',
    steps: [
      {
        id: makeStepId(),
        title: '第一步任务',
        summary: '',
        leadAssistantId: firstId,
        dependsOnStepIds: [],
        doneMeans: '',
        readonly: false,
      },
    ],
  };
}

const SuperAgentMissionCanvas: React.FC<SuperAgentMissionCanvasProps> = ({
  scopes,
  assistants,
  assistantLookup,
  projectRepos,
  selectedAssistant,
  rightExpanded,
  onToggleRightExpanded,
  viewMode,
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
  onDispatchFollowUp,
  onUpsertWorkflowDraft,
  onDiscardWorkflowDraft,
  onLaunchWorkflowDraft,
}) => {
  const [activeScopeId, setActiveScopeId] = useState<string | null>(() => scopes[0]?.id ?? null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [expandedWorkerMissionIds, setExpandedWorkerMissionIds] = useState<Set<string>>(() => new Set());
  const [templateMenuOpen, setTemplateMenuOpen] = useState(false);

  // Local optimistic editing copy of the currently focused draft so typing is instantaneous
  const [localDraft, setLocalDraft] = useState<WorkflowDraftRecord | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirtyDraftRef = useRef<WorkflowDraftRecord | null>(null);

  // Inline follow-up relay composer for live mission nodes
  const [followUpParentId, setFollowUpParentId] = useState<string | null>(null);
  const [followUpAssistantId, setFollowUpAssistantId] = useState<string>('');
  const [followUpTitle, setFollowUpTitle] = useState('');
  const [followUpSummary, setFollowUpSummary] = useState('');
  const [followUpReadonly, setFollowUpReadonly] = useState(false);

  // Virtual camera state (no native scrollbars fighting transform)
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [panning, setPanning] = useState(false);
  const panStartRef = useRef<{ x: number; y: number; originX: number; originY: number } | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const templateMenuRef = useRef<HTMLDivElement | null>(null);

  // Drag-to-connect dependency line state (draft mode)
  const [connecting, setConnecting] = useState<{
    fromStepId: string;
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  } | null>(null);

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
    }
  }, [scopes]);

  // Keep activeScopeId valid if scopes list changes
  const activeScope = useMemo<CanvasScope | null>(() => {
    if (scopes.length === 0) return null;
    if (activeScopeId) {
      const exact = scopes.find((s) => s.id === activeScopeId);
      if (exact) return exact;
    }
    return scopes[0];
  }, [activeScopeId, scopes]);

  // Sync localDraft whenever activeScope changes to a different draft or remote update arrives
  useEffect(() => {
    if (activeScope?.kind === 'draft' && activeScope.draft) {
      const remote = activeScope.draft;
      setLocalDraft((prev) => {
        if (!prev || prev.id !== remote.id) return remote;
        // If user has no unsaved edits pending, absorb remote updates (e.g., Chief updated the draft)
        if (!dirtyDraftRef.current || dirtyDraftRef.current.id !== remote.id) {
          return remote;
        }
        return prev;
      });
    } else {
      setLocalDraft(null);
    }
  }, [activeScope]);

  // Close template menu on outside click
  useEffect(() => {
    if (!templateMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!templateMenuRef.current?.contains(event.target as Node)) {
        setTemplateMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [templateMenuOpen]);

  // Effective scope uses localDraft while editing so graph updates live at 60fps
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

  const graph = useMemo(() => {
    if (!effectiveScope) {
      return { nodes: [], edges: [], groups: [], width: 520, height: 240 };
    }
    return buildMissionCanvasGraph({
      scope: effectiveScope,
      assistantLookup,
      expandedWorkerMissionIds,
    });
  }, [assistantLookup, effectiveScope, expandedWorkerMissionIds]);

  const selectedNode: CanvasGraphNode | null = useMemo(() => {
    if (!selectedNodeId) return null;
    return graph.nodes.find((n) => n.id === selectedNodeId) ?? null;
  }, [graph.nodes, selectedNodeId]);

  const handleFitView = useCallback(() => {
    const el = viewportRef.current;
    if (!el || graph.width <= 0 || graph.height <= 0) {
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
    const scaleX = (rect.width - 28) / graph.width;
    const scaleY = (rect.height - 28) / graph.height;
    const nextZoom = Math.max(MIN_ZOOM, Math.min(1, Math.min(scaleX, scaleY)));
    const roundedZoom = Math.round(nextZoom * 100) / 100;
    const centeredX = Math.round((rect.width - graph.width * roundedZoom) / 2);
    const centeredY = Math.round((rect.height - graph.height * roundedZoom) / 2);
    setZoom(roundedZoom);
    setPan({
      x: Math.max(12, centeredX),
      y: Math.max(12, centeredY),
    });
  }, [graph.height, graph.width]);

  // Auto fit when switching scope or expanding right pane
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

  // Persist draft edits with debounce + immediate flush helper
  const flushDraftSave = useCallback(
    async (draftToSave?: WorkflowDraftRecord | null) => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const target = draftToSave ?? dirtyDraftRef.current;
      if (!target || !onUpsertWorkflowDraft) return target;
      dirtyDraftRef.current = null;
      const saved = await onUpsertWorkflowDraft({
        id: target.id,
        title: target.title.trim() || '未命名规划',
        summary: target.summary,
        source: target.source,
        workspacePath: target.workspacePath ?? undefined,
        projectWorkspaceId: target.projectWorkspaceId ?? undefined,
        steps: target.steps,
      });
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
        void flushDraftSave(nextDraft).catch(() => {
          // Validation error while mid-edit; will retry on next edit or launch
        });
      }, 450);
    },
    [flushDraftSave],
  );

  useEffect(() => () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
  }, []);

  // Draft mutation helpers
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
    async (kind: DraftTemplateKind) => {
      setTemplateMenuOpen(false);
      if (!onUpsertWorkflowDraft) return;
      try {
        const req = buildTemplateDraft(kind, assistants, projectRepos[0]);
        const created = await onUpsertWorkflowDraft(req);
        seenDraftIdsRef.current.add(created.id);
        setLocalDraft(created);
        setActiveScopeId(`draft:${created.id}`);
        setSelectedNodeId(created.steps[0] ? `draft:${created.steps[0].id}` : null);
      } catch (error) {
        notificationService.error(error instanceof Error ? error.message : '创建规划草案失败');
      }
    },
    [assistants, onUpsertWorkflowDraft, projectRepos],
  );

  const handleAddDraftStep = useCallback(
    (afterStepId?: string) => {
      if (!localDraft) return;
      const newId = makeStepId();
      const parentStep = afterStepId ? localDraft.steps.find((s) => s.id === afterStepId) : undefined;
      const parentEngine = assistants.find((a) => matchesAssistantId(parentStep?.leadAssistantId, a))?.engine;
      const defaultLead = parentStep
        ? pickDifferentEngineAssistant(assistants, [parentStep.leadAssistantId], parentEngine)
        : pickAssistant(assistants, localDraft.steps.length);
      const nextStep: WorkflowDraftStep = {
        id: newId,
        title: afterStepId ? `接力步骤 ${localDraft.steps.length + 1}` : `并行步骤 ${localDraft.steps.length + 1}`,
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
      setSelectedNodeId(`draft:${newId}`);
    },
    [assistants, localDraft, scheduleDraftSave],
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
  }, [flushDraftSave, localDraft, onLaunchWorkflowDraft]);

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
  }, [localDraft, onDiscardWorkflowDraft]);

  // Live dynamic follow-up submission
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
    [followUpAssistantId, followUpReadonly, followUpSummary, followUpTitle, onDispatchFollowUp],
  );

  // Virtual camera pan & zoom
  const handleCanvasMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if ((e.target as HTMLElement).closest('.sa2-mc-node, .sa2-mc-edge-del, .sa2-mc-float-actions')) {
        return;
      }
      setPanning(true);
      panStartRef.current = {
        x: e.clientX,
        y: e.clientY,
        originX: pan.x,
        originY: pan.y,
      };
    },
    [pan.x, pan.y],
  );

  useEffect(() => {
    if (!panning) return;
    const onMove = (event: MouseEvent) => {
      const start = panStartRef.current;
      if (!start) return;
      setPan({
        x: start.originX + (event.clientX - start.x),
        y: start.originY + (event.clientY - start.y),
      });
    };
    const onUp = () => {
      setPanning(false);
      panStartRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [panning]);

  // Drag-to-connect rubber band tracking
  useEffect(() => {
    if (!connecting) return;
    const onMove = (event: MouseEvent) => {
      const el = viewportRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const stageX = (event.clientX - rect.left - pan.x) / zoom;
      const stageY = (event.clientY - rect.top - pan.y) / zoom;
      setConnecting((prev) => (prev ? { ...prev, curX: stageX, curY: stageY } : null));
    };
    const onUp = (event: MouseEvent) => {
      const targetEl = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-draft-step-id]');
      const toStepId = targetEl?.dataset.draftStepId;
      if (toStepId && connecting.fromStepId && toStepId !== connecting.fromStepId) {
        handleConnectDraftSteps(connecting.fromStepId, toStepId);
      }
      setConnecting(null);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [connecting, handleConnectDraftSteps, pan.x, pan.y, zoom]);

  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      e.preventDefault();
      const el = viewportRef.current;
      const factor = e.deltaY < 0 ? 0.08 : -0.08;
      const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round((zoom + factor) * 100) / 100));
      if (nextZoom === zoom) return;
      if (el) {
        const rect = el.getBoundingClientRect();
        const pointerX = e.clientX - rect.left;
        const pointerY = e.clientY - rect.top;
        const stageX = (pointerX - pan.x) / zoom;
        const stageY = (pointerY - pan.y) / zoom;
        setPan({
          x: Math.round(pointerX - stageX * nextZoom),
          y: Math.round(pointerY - stageY * nextZoom),
        });
      }
      setZoom(nextZoom);
    },
    [pan.x, pan.y, zoom],
  );

  const toggleWorkersForMission = useCallback((missionId: string) => {
    setExpandedWorkerMissionIds((prev) => {
      const next = new Set(prev);
      if (next.has(missionId)) next.delete(missionId);
      else next.add(missionId);
      return next;
    });
  }, []);

  // Selected draft step helpers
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

  const isDraftMode = effectiveScope?.kind === 'draft' && Boolean(localDraft);

  return (
    <section className="sa2-canvas-shell" data-testid="sa-mission-canvas">
      {/* Scope Switcher + Canvas Controls */}
      <div className="sa2-mc-bar">
        <div className="sa2-mc-scopes" role="tablist" aria-label="作战流切换">
          {scopes.map((scope) => {
            const isCurrent = effectiveScope?.id === scope.id;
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
                role="tab"
                aria-selected={isCurrent}
                className={`sa2-mc-scope-chip ${toneClass} ${isCurrent ? 'is-active' : ''}`}
                data-testid={`sa-canvas-scope-${scope.id}`}
                onClick={() => {
                  setActiveScopeId(scope.id);
                  setSelectedNodeId(null);
                  setFollowUpParentId(null);
                }}
                title={`${scope.title} · ${scope.subtitle}`}
              >
                {scope.kind === 'draft' ? (
                  <Sparkles size={11} className="sa2-mc-scope-chip__icon" />
                ) : (
                  <span className={`sa2-mc-scope-dot sa2-mc-scope-dot--${toneClass}`} />
                )}
                <span className="sa2-mc-scope-chip__title">{scope.title}</span>
                <span className="sa2-mc-scope-chip__meta">
                  {scope.kind === 'draft'
                    ? `${scope.totalCount}步`
                    : scope.totalCount > 1
                      ? `${scope.completedCount}/${scope.totalCount}`
                      : ''}
                </span>
              </button>
            );
          })}
        </div>

        <div className="sa2-mc-controls">
          <div className="sa2-mc-template-wrap" ref={templateMenuRef}>
            <button
              type="button"
              className="sa2-mc-action-btn sa2-mc-action-btn--primary"
              data-testid="sa-canvas-new-plan-btn"
              onClick={() => setTemplateMenuOpen((v) => !v)}
              disabled={busyAction?.startsWith('draft:')}
            >
              <Plus size={12} />
              <span>新建规划</span>
              <ChevronDown size={11} />
            </button>
            {templateMenuOpen && (
              <div className="sa2-mc-template-menu" data-testid="sa-canvas-template-menu">
                <button type="button" onClick={() => void handleCreateDraft('blank')}>
                  <strong>空白规划</strong>
                  <span>从 1 个节点自由搭建串行/并行/汇合图</span>
                </button>
                <button type="button" onClick={() => void handleCreateDraft('implement_review')}>
                  <strong>实现 + 独立挑刺</strong>
                  <span>主程实现完成后，自动接力另一位助理挑刺</span>
                </button>
                <button type="button" onClick={() => void handleCreateDraft('parallel_race')}>
                  <strong>多模型赛马</strong>
                  <span>2 路异构助理并行出方案，尾部汇总对比</span>
                </button>
                <button type="button" onClick={() => void handleCreateDraft('three_stage_relay')}>
                  <strong>三段接力</strong>
                  <span>调研规划 → 编码实现 → 独立验收</span>
                </button>
              </div>
            )}
          </div>

          <div className="sa2-mc-zoom">
            <button
              type="button"
              className="sa2-icon-btn"
              onClick={() => setZoom((z) => Math.max(MIN_ZOOM, Math.round((z - 0.1) * 100) / 100))}
              title="缩小"
              aria-label="缩小画布"
            >
              <Minus size={12} />
            </button>
            <span className="sa2-mc-zoom__val">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              className="sa2-icon-btn"
              onClick={() => setZoom((z) => Math.min(MAX_ZOOM, Math.round((z + 0.1) * 100) / 100))}
              title="放大"
              aria-label="放大画布"
            >
              <Plus size={12} />
            </button>
            <button
              type="button"
              className="sa2-icon-btn"
              onClick={handleFitView}
              title="适应居中"
              aria-label="适应居中"
            >
              <Maximize2 size={11} />
            </button>
          </div>

          <div className="sa2-mc-mode-switch" role="group" aria-label="视图切换">
            <button
              type="button"
              className={`sa2-mc-mode-btn ${viewMode === 'canvas' ? 'is-active' : ''}`}
              data-testid="sa-workbench-view-canvas"
              onClick={() => onViewModeChange('canvas')}
              title="作战画布视图"
            >
              <Workflow size={12} />
              <span>画布</span>
            </button>
            <button
              type="button"
              className={`sa2-mc-mode-btn ${viewMode === 'list' ? 'is-active' : ''}`}
              data-testid="sa-workbench-view-list"
              onClick={() => onViewModeChange('list')}
              title="全部历史任务列表"
            >
              <List size={12} />
              <span>列表</span>
            </button>
          </div>

          {onToggleRightExpanded && (
            <button
              type="button"
              className="sa2-icon-btn"
              data-testid="sa-canvas-expand-btn"
              onClick={onToggleRightExpanded}
              title={rightExpanded ? '恢复默认分栏' : '宽屏展开画布'}
              aria-label={rightExpanded ? '恢复默认分栏' : '宽屏展开画布'}
            >
              {rightExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
          )}
        </div>
      </div>

      {/* Chief-proposed Draft Banner */}
      {isDraftMode && localDraft && (
        <div className="sa2-mc-draft-banner" data-testid="sa-canvas-draft-banner">
          <div className="sa2-mc-draft-banner__left">
            <Sparkles size={13} />
            <span>
              {localDraft.source === 'chief'
                ? 'Super Agent 推送了规划草案 · 可点选节点换人/改要求，或从右锚点拖线建依赖'
                : '规划编辑中 · 点节点右「+」接下游，从圆点拖线可连多路汇合'}
            </span>
          </div>
          <button
            type="button"
            className="sa2-ghost-btn"
            data-testid="sa-canvas-add-parallel-btn"
            onClick={() => handleAddDraftStep()}
          >
            <Plus size={11} />
            <span>加并行步骤</span>
          </button>
        </div>
      )}

      {/* Main Canvas Stage */}
      {!effectiveScope ? (
        <div className="sa2-mc-empty" data-testid="sa-canvas-empty">
          <div className="sa2-mc-empty__head">
            <Workflow size={20} />
            <div>
              <h4>作战画布就绪</h4>
              <p>直接在左侧对话让 Super Agent 帮你出规划图，或选一个套路在画布上快速排兵布阵。</p>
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
              <span>自由编排 DAG</span>
            </button>
          </div>
        </div>
      ) : (
        <div
          ref={viewportRef}
          className={`sa2-mc-viewport ${panning ? 'is-panning' : ''} ${connecting ? 'is-connecting' : ''}`}
          onMouseDown={handleCanvasMouseDown}
          onWheel={handleWheel}
        >
          <div
            className="sa2-mc-stage"
            style={{
              width: `${graph.width}px`,
              height: `${graph.height}px`,
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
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
              {graph.edges.map((edge) => (
                <path
                  key={edge.id}
                  d={edge.path}
                  className={`sa2-mc-edge sa2-mc-edge--${edge.tone} ${edge.animated ? 'is-animated' : ''} ${edge.dashed ? 'is-dashed' : ''}`}
                />
              ))}
              {connecting && (
                <path
                  d={buildBezierPath(connecting.startX, connecting.startY, connecting.curX, connecting.curY).path}
                  className="sa2-mc-edge sa2-mc-edge--draft is-dashed is-rubber"
                />
              )}
            </svg>

            {/* Removable Edge Buttons (Draft mode) */}
            {isDraftMode && graph.edges.map((edge) =>
              edge.removable && edge.fromStepId && edge.toStepId ? (
                <button
                  key={`del:${edge.id}`}
                  type="button"
                  className="sa2-mc-edge-del"
                  style={{ left: `${edge.midX}px`, top: `${edge.midY}px` }}
                  title="断开此依赖连线"
                  aria-label="断开此依赖连线"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRemoveDraftEdge(edge.fromStepId!, edge.toStepId!);
                  }}
                >
                  <X size={10} />
                </button>
              ) : null,
            )}

            {/* HTML Nodes Layer */}
            {graph.nodes.map((node) => {
              const isSelected = selectedNode?.id === node.id;
              const matchesTeamFilter =
                !selectedAssistant
                || node.kind === 'synthesis'
                || matchesAssistantId(node.assistantId, selectedAssistant)
                || (node.mission && matchesAssistantId(node.mission.leadAssistantId, selectedAssistant));
              const isDimmed = Boolean(selectedAssistant && !matchesTeamFilter && !isDraftMode);

              return (
                <div
                  key={node.id}
                  role="button"
                  tabIndex={0}
                  data-testid={`sa-mc-node-${node.id}`}
                  data-draft-step-id={node.stepId}
                  className={`sa2-mc-node sa2-mc-node--${node.kind} sa2-mc-node--tone-${node.tone} ${isSelected ? 'is-selected' : ''} ${isDimmed ? 'is-dimmed' : ''}`}
                  style={{
                    left: `${node.x}px`,
                    top: `${node.y}px`,
                    width: `${node.width}px`,
                    height: `${node.height}px`,
                  }}
                  onClick={() => {
                    if (node.kind === 'synthesis') {
                      handleQuoteScopeDigest();
                      return;
                    }
                    setSelectedNodeId(node.id);
                    if (followUpParentId && node.mission?.id !== followUpParentId) {
                      setFollowUpParentId(null);
                    }
                  }}
                  onDoubleClick={() => {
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
                  {/* Input Port (Draft Mode) */}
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
                      {node.statusLabel}
                    </span>
                  </div>

                  <div className="sa2-mc-node__title" title={node.title}>
                    {node.title}
                  </div>
                  <div className="sa2-mc-node__sub" title={node.subtitle}>
                    {node.subtitle}
                  </div>

                  {/* Bottom Chips (Artifacts + L0 Workers Progressive Disclosure) */}
                  <div className="sa2-mc-node__chips">
                    {Boolean(node.artifactCount && node.artifactCount > 0) && node.mission && (
                      <button
                        type="button"
                        className="sa2-mc-node-chip"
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

                  {/* Output Port + Quick Append Downstream (Draft Mode) */}
                  {node.kind === 'draft_step' && node.stepId && (
                    <>
                      <button
                        type="button"
                        className="sa2-mc-port sa2-mc-port--out"
                        title="按住拖到另一个节点建立依赖连线"
                        aria-label="拖出依赖连线"
                        onMouseDown={(e) => {
                          e.stopPropagation();
                          setConnecting({
                            fromStepId: node.stepId!,
                            startX: node.x + node.width,
                            startY: node.y + node.height / 2,
                            curX: node.x + node.width + 24,
                            curY: node.y + node.height / 2,
                          });
                        }}
                      />
                      <button
                        type="button"
                        className="sa2-mc-node-append"
                        data-testid={`sa-mc-append-${node.stepId}`}
                        title="追加下游接力步骤"
                        aria-label="追加下游接力步骤"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleAddDraftStep(node.stepId);
                        }}
                      >
                        <Plus size={11} />
                      </button>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Bottom Dock A: Draft Plan Editor & Launch Bar */}
      {isDraftMode && localDraft && (
        <div className="sa2-mc-dock sa2-mc-dock--draft" data-testid="sa-canvas-draft-dock">
          <div className="sa2-mc-draft-bar">
            <input
              type="text"
              className="sa2-mc-input sa2-mc-input--title"
              value={localDraft.title}
              placeholder="规划名称（例如：搜索一切重构与验收）"
              data-testid="sa-draft-title-input"
              onChange={(e) => mutateDraft((prev) => ({ ...prev, title: e.target.value }))}
            />
            <select
              className="sa2-mc-select"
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
              <option value="">不绑定项目（直接委派或自定义路径）</option>
              {projectRepos.map((repo) => (
                <option key={repo.id} value={repo.id}>
                  {repo.label}
                </option>
              ))}
            </select>
            <div className="sa2-mc-draft-bar__actions">
              <button
                type="button"
                className="sa2-ghost-btn sa2-ghost-btn--danger"
                data-testid="sa-draft-discard-btn"
                disabled={busyAction === `draft-discard:${localDraft.id}`}
                onClick={() => void handleDiscardDraft()}
              >
                <Trash2 size={11} />
                <span>丢弃</span>
              </button>
              <Button
                type="button"
                variant="primary"
                size="xs"
                data-testid="sa-draft-launch-btn"
                loading={busyAction === `draft-launch:${localDraft.id}`}
                disabled={localDraft.steps.length === 0 || !localDraft.title.trim()}
                onClick={() => void handleLaunchDraft()}
              >
                <Play size={11} />
                <span>确认启动（{localDraft.steps.length} 步）</span>
              </Button>
            </div>
          </div>

          {selectedDraftStep && (
            <div className="sa2-mc-step-editor" data-testid="sa-draft-step-editor">
              <div className="sa2-mc-step-editor__row">
                <select
                  className="sa2-mc-select sa2-mc-select--assistant"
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
                  <span>仅只读</span>
                </label>
                <button
                  type="button"
                  className="sa2-ghost-btn"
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
                </button>
              </div>
              <div className="sa2-mc-step-editor__row">
                <input
                  type="text"
                  className="sa2-mc-input"
                  value={selectedDraftStep.summary}
                  placeholder="给这位助理的具体任务要求 / Prompt…"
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
                <input
                  type="text"
                  className="sa2-mc-input sa2-mc-input--done"
                  value={selectedDraftStep.doneMeans ?? ''}
                  placeholder="验收标准（可选）"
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
            </div>
          )}
        </div>
      )}

      {/* Bottom Dock B: Live Node Inspector + Dynamic Follow-Up Relay */}
      {!isDraftMode && selectedNode && selectedNode.kind !== 'synthesis' && (
        <div className="sa2-mc-dock sa2-mc-dock--live" data-testid="sa-canvas-live-inspector">
          <div className="sa2-mc-inspector-head">
            <div className="sa2-mc-inspector-title">
              <span className={`sa2-mc-status-dot sa2-mc-status-dot--${selectedNode.tone}`} />
              <strong>{selectedNode.title}</strong>
              <span className="sa2-engine-chip">{selectedNode.ownerName}</span>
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

          <p className="sa2-mc-inspector-desc">{selectedNode.subtitle}</p>

          <div className="sa2-mc-inspector-actions">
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

          {/* Inline Follow-Up Relay Composer */}
          {selectedNode.kind === 'mission' && selectedNode.mission && followUpParentId === selectedNode.mission.id && (
            <form
              className="sa2-mc-followup-form"
              data-testid="sa-mc-followup-form"
              onSubmit={(e) => void handleSubmitFollowUp(e, selectedNode.mission!)}
            >
              <select
                className="sa2-mc-select sa2-mc-select--assistant"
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
              <label className="sa2-mc-readonly-toggle">
                <input
                  type="checkbox"
                  checked={followUpReadonly}
                  onChange={(e) => setFollowUpReadonly(e.target.checked)}
                />
                <span>只读</span>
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
            </form>
          )}

          {/* Worker Steer Form */}
          {canSteerSelectedWorker && selectedWorker && (
            <form className="sa2-steer-form" onSubmit={(e) => void handleSteerSubmit(e)}>
              <input
                type="text"
                value={workerSteerText}
                onChange={(e) => onSteerDraftChange(selectedWorker.id, e.target.value)}
                placeholder={`直接向 ${selectedWorker.roleName} 发送纠偏指令…`}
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
        </div>
      )}
    </section>
  );
};

export default SuperAgentMissionCanvas;
