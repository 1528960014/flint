import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Check,
  Eye,
  EyeOff,
  Link2,
  Maximize2,
  Minimize2,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { Button, Select, type SelectOption } from '@openbitfun/ui';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import {
  ENGINE_OPTIONS,
  localizeAlertKind,
  localizeApprovalKind,
  localizeEngineLabel,
  localizeMemoryStatus,
  localizeMemoryTrack,
  localizeMissionStatus,
  type ApprovalItem,
  type ChiefMemorySearchResponse,
  type DelegationRecord,
  type MissionRecord,
  type ProactiveAlert,
  type SuperAgentOverview,
  type UpdateAssistantProfileRequest,
  type WorkerRunRecord,
} from '@/core/super-agent';
import SuperAgentPreviewPane from './SuperAgentPreviewPane';
import type { SuperAgentArtifact } from './superAgentArtifacts';
import {
  deriveMissionEffectiveStatus,
  formatRelativeTime,
  humanizeMissionSummary,
  matchesAssistantId,
  shortEngineBadge,
  type AssistantViewItem,
  type LiveTarget,
  type MissionFilter,
  type RightOpsTab,
} from './superAgentViewModel';

export interface SuperAgentOpsPanelProps {
  overview: SuperAgentOverview | null;
  assistants: AssistantViewItem[];
  assistantLookup?: AssistantViewItem[];
  hiddenMissionIds?: string[];
  rightTab: RightOpsTab;
  onRightTabChange: (tab: RightOpsTab) => void;
  artifacts?: SuperAgentArtifact[];
  artifactCountByMission?: Map<string, number>;
  selectedArtifactId?: string | null;
  isActive?: boolean;
  isDraggingSplit?: boolean;
  rightExpanded?: boolean;
  onToggleRightExpanded?: () => void;
  onSelectArtifact?: (id: string) => void;
  onPinPreviewTarget?: (target: string) => void;
  onUnpinPreviewTarget?: (pinId: string) => void;
  busyAction: string | null;
  searching: boolean;
  searchResult: ChiefMemorySearchResponse | null;
  onOpenLiveTarget: (target: LiveTarget) => void;
  onOpenPreviewForMission?: (missionId: string, approvalId?: string) => void;
  onQuoteToChief: (label: string, text?: string) => void;
  onApproveSingle: (item: ApprovalItem, decision: 'approve' | 'reject') => void;
  onApproveAll: (items: ApprovalItem[]) => void;
  onResumeWorker: (workerId: string, overrideEngine?: string) => void;
  onCancelMission?: (missionId: string) => void;
  onRetryMission?: (mission: MissionRecord) => void;
  onHideMission?: (missionId: string) => void;
  onClearFailedMissions?: (missionIds: string[]) => void;
  onRestoreHiddenMissions?: () => void;
  onRunPatrol: () => void;
  onDismissAlert: (alertId: string, snoozeSecs?: number) => void;
  onSearchMemory: (query: string, includeSuperseded: boolean) => void;
  onClearMemorySearch: () => void;
  onUpdateAssistantProfile?: (request: UpdateAssistantProfileRequest) => Promise<void>;
}

function canApprove(item: ApprovalItem): boolean {
  return item.status === 'pending' && (item.kind === 'merge_worktree' || item.kind === 'accept_readonly');
}

function canDiscard(item: ApprovalItem): boolean {
  return canApprove(item) || (item.status === 'pending' && item.kind === 'escalation');
}

function statusPillClass(status: MissionRecord['status']): string {
  switch (status) {
    case 'running':
      return 'sa2-pill sa2-pill--accent';
    case 'needs_approval':
    case 'interrupted':
      return 'sa2-pill sa2-pill--warn';
    case 'completed':
      return 'sa2-pill sa2-pill--ok';
    case 'failed':
      return 'sa2-pill sa2-pill--danger';
    default:
      return 'sa2-pill sa2-pill--muted';
  }
}

function normalizeSelect(value: string | number | (string | number)[]): string {
  if (Array.isArray(value)) return value[0] !== undefined ? String(value[0]) : '';
  return String(value ?? '');
}

const SuperAgentOpsPanel: React.FC<SuperAgentOpsPanelProps> = ({
  overview,
  assistants,
  assistantLookup,
  hiddenMissionIds = [],
  rightTab,
  onRightTabChange,
  artifacts = [],
  artifactCountByMission,
  selectedArtifactId = null,
  isActive = true,
  isDraggingSplit = false,
  rightExpanded = false,
  onToggleRightExpanded,
  onSelectArtifact,
  onPinPreviewTarget,
  onUnpinPreviewTarget,
  busyAction,
  searching,
  searchResult,
  onOpenLiveTarget,
  onOpenPreviewForMission,
  onQuoteToChief,
  onApproveSingle,
  onApproveAll,
  onResumeWorker,
  onCancelMission,
  onRetryMission,
  onHideMission,
  onClearFailedMissions,
  onRestoreHiddenMissions,
  onRunPatrol,
  onDismissAlert,
  onSearchMemory,
  onClearMemorySearch,
  onUpdateAssistantProfile,
}) => {
  const { t } = useTranslation('scenes/profile');
  const [missionFilter, setMissionFilter] = useState<MissionFilter>('all');
  const [expandedApprovalIds, setExpandedApprovalIds] = useState<Record<string, boolean>>({});
  const [memoryQuery, setMemoryQuery] = useState('');
  const [includeSuperseded, setIncludeSuperseded] = useState(false);
  const [overrideEngineByWorker, setOverrideEngineByWorker] = useState<Record<string, string>>({});
  const [editingAssistantId, setEditingAssistantId] = useState<string | null>(null);
  const [profileSpecialtiesDraft, setProfileSpecialtiesDraft] = useState('');
  const [profileFocusDraft, setProfileFocusDraft] = useState('');
  const [profileNotesDraft, setProfileNotesDraft] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);

  const allWorkers = overview?.workers ?? [];
  const allMissions = overview?.missions ?? [];
  const allApprovals = overview?.pendingApprovals ?? [];
  const allAlerts = overview?.activeAlerts ?? [];
  const recentTimeline = overview?.recentTimeline ?? [];

  const lookupPool = assistantLookup ?? assistants;
  const hiddenSet = useMemo(() => new Set(hiddenMissionIds), [hiddenMissionIds]);

  const delegationsByMission = useMemo(
    () => new Map<string, DelegationRecord>((overview?.delegations ?? []).map((d) => [d.missionId, d])),
    [overview?.delegations],
  );

  const missionById = useMemo(
    () => new Map<string, MissionRecord>(allMissions.map((m) => [m.id, m])),
    [allMissions],
  );

  const downstreamCountByMission = useMemo(() => {
    const counts = new Map<string, number>();
    for (const mission of allMissions) {
      for (const depId of mission.dependsOnMissionIds ?? []) {
        counts.set(depId, (counts.get(depId) ?? 0) + 1);
      }
    }
    return counts;
  }, [allMissions]);

  const findAssistant = (candidateId: string): AssistantViewItem | undefined =>
    lookupPool.find((a) => matchesAssistantId(candidateId, a));

  const pendingApprovals = useMemo(
    () => allApprovals.filter((a) => a.status === 'pending' || a.status === 'applying' || a.status === 'needs_review'),
    [allApprovals],
  );

  const approvableBatch = useMemo(() => {
    const approvable = pendingApprovals.filter(canApprove);
    if (approvable.length <= 1) return [];
    const homogeneous = approvable.every((item) => item.kind === approvable[0].kind);
    return homogeneous ? approvable : [];
  }, [pendingApprovals]);

  const interruptedWorkers = useMemo(
    () => allWorkers.filter((w) => w.status === 'interrupted' && !w.supersededBy),
    [allWorkers],
  );

  const allMissionCards = useMemo(() => {
    return allMissions
      .map((mission) => {
        const delegation = delegationsByMission.get(mission.id);
        const effectiveStatus = deriveMissionEffectiveStatus(mission, allWorkers, delegation, allApprovals);
        const owner = findAssistant(mission.leadAssistantId);
        const summary = humanizeMissionSummary(mission, allWorkers, delegation);
        const latestWorker = allWorkers.find((w) => w.missionId === mission.id && !w.supersededBy);
        const isTerminalHidden =
          hiddenSet.has(mission.id)
          && (effectiveStatus === 'failed' || effectiveStatus === 'cancelled' || effectiveStatus === 'completed');
        return {
          mission,
          delegation,
          effectiveStatus,
          owner,
          summary,
          latestWorker,
          isTerminalHidden,
        };
      })
      .sort((a, b) => Date.parse(b.mission.updatedAt) - Date.parse(a.mission.updatedAt));
  }, [allApprovals, allMissions, allWorkers, delegationsByMission, hiddenSet, lookupPool]);

  const missionCards = useMemo(
    () => allMissionCards.filter((item) => !item.isTerminalHidden),
    [allMissionCards],
  );
  const hiddenCount = allMissionCards.length - missionCards.length;

  const failedMissionIds = useMemo(
    () =>
      missionCards
        .filter((m) => m.effectiveStatus === 'failed' || m.effectiveStatus === 'cancelled')
        .map((m) => m.mission.id),
    [missionCards],
  );

  const filteredMissions = useMemo(() => {
    return missionCards.filter((item) => {
      if (missionFilter === 'running') {
        return item.effectiveStatus === 'running' || item.effectiveStatus === 'planned';
      }
      if (missionFilter === 'approval') return item.effectiveStatus === 'needs_approval';
      if (missionFilter === 'done') return item.effectiveStatus === 'completed';
      if (missionFilter === 'failed') {
        return item.effectiveStatus === 'failed' || item.effectiveStatus === 'cancelled';
      }
      return true;
    });
  }, [missionCards, missionFilter]);

  const runningCount = useMemo(
    () => missionCards.filter((m) => m.effectiveStatus === 'running').length,
    [missionCards],
  );
  const completedCount = useMemo(
    () => missionCards.filter((m) => m.effectiveStatus === 'completed').length,
    [missionCards],
  );

  // Group multi-step workflows (serial relays & parallel races) into compact linear strips.
  const workflowStrips = useMemo(() => {
    const groups = new Map<string, typeof missionCards>();
    for (const card of missionCards) {
      const wfId = card.mission.workflowId?.trim();
      if (!wfId) continue;
      const list = groups.get(wfId);
      if (list) list.push(card);
      else groups.set(wfId, [card]);
    }
    const strips: Array<{
      workflowId: string;
      isParallel: boolean;
      label: string;
      steps: typeof missionCards;
      completedCount: number;
      latestUpdatedAt: number;
    }> = [];
    for (const [workflowId, list] of groups.entries()) {
      if (list.length < 2) continue;
      const depDepth = (id: string, seen = new Set<string>()): number => {
        if (seen.has(id)) return 0;
        seen.add(id);
        const target = list.find((item) => item.mission.id === id);
        const deps = target?.mission.dependsOnMissionIds ?? [];
        if (deps.length === 0) return 0;
        return 1 + Math.max(...deps.map((d) => depDepth(d, seen)));
      };
      const sorted = [...list].sort((a, b) => {
        const diff = depDepth(a.mission.id) - depDepth(b.mission.id);
        if (diff !== 0) return diff;
        return Date.parse(a.mission.createdAt) - Date.parse(b.mission.createdAt);
      });
      const isParallel = sorted.every((item) => !(item.mission.dependsOnMissionIds?.length));
      const done = sorted.filter((item) => item.effectiveStatus === 'completed').length;
      const latestUpdatedAt = Math.max(...sorted.map((item) => Date.parse(item.mission.updatedAt) || 0));
      const label = workflowId.includes('implement_review')
        ? '实现 + 独立挑刺'
        : workflowId.includes('three_stage_relay')
          ? '三段接力'
          : isParallel
            ? '多模型赛马'
            : '异构接力';
      strips.push({
        workflowId,
        isParallel,
        label,
        steps: sorted,
        completedCount: done,
        latestUpdatedAt,
      });
    }
    strips.sort((a, b) => b.latestUpdatedAt - a.latestUpdatedAt);
    return strips.slice(0, 3);
  }, [missionCards]);

  const opsSummaryText = useMemo(() => {
    if (runningCount > 0) return `${runningCount} 项进行中`;
    if (pendingApprovals.length > 0) return `${pendingApprovals.length} 项待拍板`;
    if (completedCount > 0) return `${completedCount} 项已完成`;
    return `${assistants.length} 位助理待命`;
  }, [assistants.length, completedCount, pendingApprovals.length, runningCount]);

  const alertBadgeCount = allAlerts.length + interruptedWorkers.length;

  const engineOverrideOptions = useMemo<SelectOption[]>(() => [
    { value: '', label: t('superAgent.recovery.keepEngine') },
    ...ENGINE_OPTIONS.map((engine) => ({
      value: engine,
      label: localizeEngineLabel(engine, t),
    })),
  ], [t]);

  const toggleApprovalDetails = (id: string) => {
    setExpandedApprovalIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleMemorySubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const q = memoryQuery.trim();
    if (!q) {
      onClearMemorySearch();
      return;
    }
    onSearchMemory(q, includeSuperseded);
  };

  const startEditingProfile = (assistant: AssistantViewItem) => {
    if (editingAssistantId === assistant.id) {
      setEditingAssistantId(null);
      return;
    }
    setEditingAssistantId(assistant.id);
    setProfileSpecialtiesDraft((assistant.profile?.specialties ?? []).join(', '));
    setProfileFocusDraft((assistant.profile?.activeFocus ?? []).join(', '));
    setProfileNotesDraft(assistant.profile?.notes ?? '');
  };

  const handleSaveProfile = async (event: React.FormEvent, assistant: AssistantViewItem) => {
    event.preventDefault();
    if (!onUpdateAssistantProfile || savingProfile) return;
    const splitTags = (raw: string) =>
      raw
        .split(/[,，、;；]/)
        .map((s) => s.trim())
        .filter(Boolean);
    setSavingProfile(true);
    try {
      await onUpdateAssistantProfile({
        assistantId: assistant.id,
        displayName: assistant.name,
        engine: assistant.engine,
        specialties: splitTags(profileSpecialtiesDraft),
        activeFocus: splitTags(profileFocusDraft),
        notes: profileNotesDraft.trim(),
      });
      setEditingAssistantId(null);
    } catch {
      // Error toast is already surfaced by the parent handler.
    } finally {
      setSavingProfile(false);
    }
  };

  return (
    <div className="sa2-ops" data-testid="sa-ops-panel">
      <div className="sa2-ops-tabs">
        <div className="sa2-tab-list" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={rightTab === 'board'}
            className={`sa2-tab-btn ${rightTab === 'board' ? 'is-active' : ''}`}
            data-testid="sa-tab-board"
            onClick={() => onRightTabChange('board')}
          >
            <span>工作台</span>
            {pendingApprovals.length > 0 && (
              <span className="sa2-badge sa2-badge--warn">{pendingApprovals.length}</span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={rightTab === 'preview'}
            className={`sa2-tab-btn ${rightTab === 'preview' ? 'is-active' : ''}`}
            data-testid="sa-tab-preview"
            onClick={() => onRightTabChange('preview')}
          >
            <span>产物</span>
            {artifacts.length > 0 && <span className="sa2-badge">{artifacts.length}</span>}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={rightTab === 'alerts'}
            className={`sa2-tab-btn ${rightTab === 'alerts' ? 'is-active' : ''}`}
            data-testid="sa-tab-alerts"
            onClick={() => onRightTabChange('alerts')}
          >
            <span>动态</span>
            {alertBadgeCount > 0 && <span className="sa2-badge">{alertBadgeCount}</span>}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={rightTab === 'memory'}
            className={`sa2-tab-btn ${rightTab === 'memory' ? 'is-active' : ''}`}
            data-testid="sa-tab-memory"
            onClick={() => onRightTabChange('memory')}
          >
            <span>全局记忆</span>
          </button>
        </div>

        <div className="sa2-ops-tabs__right">
          {rightTab === 'preview' && onToggleRightExpanded ? (
            <button
              type="button"
              className="sa2-icon-btn"
              data-testid="sa-preview-expand-btn"
              onClick={onToggleRightExpanded}
              title={rightExpanded ? '恢复默认分栏' : '宽屏预览'}
              aria-label={rightExpanded ? '恢复默认分栏' : '宽屏预览'}
            >
              {rightExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
          ) : (
            <span className="sa2-ops-summary">{opsSummaryText}</span>
          )}
        </div>
      </div>

      <div className={`sa2-ops-body ${rightTab === 'preview' ? 'sa2-ops-body--preview' : ''}`}>
        {rightTab === 'preview' && (
          <SuperAgentPreviewPane
            artifacts={artifacts}
            overview={overview}
            assistants={lookupPool}
            selectedArtifactId={selectedArtifactId}
            isActive={isActive}
            isDraggingSplit={isDraggingSplit}
            busyAction={busyAction}
            onSelectArtifact={(id) => onSelectArtifact?.(id)}
            onPinTarget={(target) => onPinPreviewTarget?.(target)}
            onUnpinTarget={(pinId) => onUnpinPreviewTarget?.(pinId)}
            onQuoteToChief={onQuoteToChief}
            onOpenLiveTarget={onOpenLiveTarget}
            onApproveSingle={onApproveSingle}
          />
        )}

        {rightTab === 'board' && (
          <>
            {/* 1. Pending Approvals (only rendered when items exist) */}
            {pendingApprovals.length > 0 && (
              <section className="sa2-section" data-testid="sa-approvals-section">
                <div className="sa2-section-head">
                  <span className="sa2-section-title">
                    待你拍板 <span className="sa2-badge sa2-badge--warn">{pendingApprovals.length}</span>
                  </span>
                  {approvableBatch.length > 1 && (
                    <Button
                      type="button"
                      variant="primary"
                      size="xs"
                      disabled={busyAction === 'resolveApprovals'}
                      data-testid="sa-approve-all-btn"
                      onClick={() => onApproveAll(approvableBatch)}
                    >
                      全部同意 ({approvableBatch.length})
                    </Button>
                  )}
                </div>

                <div className="sa2-card-stack">
                  {pendingApprovals.map((item) => {
                    const owner = findAssistant(item.leadAssistantId);
                    const hasDetail = Boolean(
                      item.diffStats || item.branch || item.mergeReview || item.worktreePath || item.decisionNote || item.gitResult,
                    );
                    const expanded = Boolean(expandedApprovalIds[item.id]);
                    return (
                      <article
                        key={item.id}
                        className="sa2-card sa2-card--approval"
                        data-testid={`sa-approval-card-${item.id}`}
                      >
                        <div className="sa2-card-top">
                          <div className="sa2-card-meta">
                            <span className="sa2-owner-tag">
                              {owner ? (
                                <AssistantAvatar
                                  size={18}
                                  presetId={owner.avatarPresetId}
                                  emoji={owner.avatarEmoji}
                                  stableKey={owner.id}
                                  name={owner.name}
                                />
                              ) : (
                                <span
                                  className="sa2-mini-dot"
                                  style={{ background: 'var(--openbitfun-color-accent-primary)' }}
                                />
                              )}
                              {owner?.displayLabel ?? item.leadAssistantId}
                            </span>
                            <span>· {localizeApprovalKind(item.kind, t)}</span>
                            {item.createdAt && <span>· {formatRelativeTime(item.createdAt)}</span>}
                          </div>
                          <span className="sa2-pill sa2-pill--warn">
                            {item.status === 'applying'
                              ? '处理中'
                              : item.status === 'needs_review'
                                ? '需人工核对'
                                : '待确认'}
                          </span>
                        </div>

                        <h4 className="sa2-card-title">{item.title}</h4>
                        {item.summary && <p className="sa2-card-summary">{item.summary}</p>}

                        {hasDetail && expanded && (
                          <div className="sa2-diff-box">
                            {item.diffStats && <div>变更统计：{item.diffStats}</div>}
                            {item.branch && <div>分支：{item.branch}</div>}
                            {item.mergeReview && (
                              <div>
                                提交：{item.mergeReview.sourceOid} → {item.mergeReview.targetRef}
                              </div>
                            )}
                            {item.worktreePath && <div>目录：{item.worktreePath}</div>}
                            {item.decisionNote && <div>备注：{item.decisionNote}</div>}
                            {item.gitResult && <div>Git 结果：{item.gitResult}</div>}
                          </div>
                        )}

                        <div className="sa2-card-foot">
                          <div className="sa2-card-foot-left">
                            {hasDetail && (
                              <button
                                type="button"
                                className="sa2-ghost-btn"
                                onClick={() => toggleApprovalDetails(item.id)}
                              >
                                {expanded ? '收起细节' : '查看细节'}
                              </button>
                            )}
                            {item.missionId && (
                              <button
                                type="button"
                                className="sa2-ghost-btn"
                                onClick={() => onOpenLiveTarget({ type: 'mission', missionId: item.missionId })}
                              >
                                看现场
                              </button>
                            )}
                            {item.missionId && onOpenPreviewForMission && (
                              <button
                                type="button"
                                className="sa2-ghost-btn"
                                data-testid={`sa-approval-preview-${item.id}`}
                                onClick={() => onOpenPreviewForMission(item.missionId, item.id)}
                              >
                                预览
                              </button>
                            )}
                            <button
                              type="button"
                              className="sa2-ghost-btn"
                              onClick={() => onQuoteToChief(`待拍板：${item.title}`, `${item.title}\n${item.summary}`)}
                            >
                              先商量
                            </button>
                          </div>

                          <div className="sa2-card-foot-actions">
                            {item.status === 'pending' && canDiscard(item) && (
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                disabled={busyAction === 'resolveApprovals'}
                                onClick={() => onApproveSingle(item, 'reject')}
                              >
                                {t('superAgent.mc.discard')}
                              </Button>
                            )}
                            {item.status === 'pending' && canApprove(item) && (
                              <Button
                                type="button"
                                variant="primary"
                                size="xs"
                                disabled={busyAction === 'resolveApprovals'}
                                onClick={() => onApproveSingle(item, 'approve')}
                              >
                                {item.kind === 'merge_worktree'
                                  ? t('superAgent.mc.mergeNow')
                                  : t('superAgent.mc.acceptNow')}
                              </Button>
                            )}
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
            )}

            {/* 2. Missions Stream */}
            <section className="sa2-section" data-testid="sa-missions-section">
              <div className="sa2-section-head">
                <span className="sa2-section-title">
                  任务流 <span className={`sa2-badge ${runningCount > 0 ? 'sa2-badge--accent' : ''}`}>{missionCards.length}</span>
                </span>
                <div className="sa2-filter-row">
                  {([
                    ['all', '全部'],
                    ['running', '进行中'],
                    ['approval', '待拍板'],
                    ['done', '已完成'],
                    ['failed', '已失败'],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={`sa2-filter-chip ${missionFilter === key ? 'is-active' : ''}`}
                      onClick={() => setMissionFilter(key)}
                    >
                      {label}
                    </button>
                  ))}
                  {failedMissionIds.length > 0 && onClearFailedMissions && (
                    <button
                      type="button"
                      className="sa2-filter-chip sa2-filter-chip--action"
                      data-testid="sa-clear-failed-btn"
                      onClick={() => onClearFailedMissions(failedMissionIds)}
                      title="隐藏全部已失败或已取消的历史记录"
                    >
                      <Trash2 size={11} />
                      <span>清理失败</span>
                    </button>
                  )}
                </div>
              </div>

              {workflowStrips.length > 0 && (
                <div className="sa2-workflow-list" data-testid="sa-workflow-strips">
                  {workflowStrips.map((strip) => (
                    <div
                      key={strip.workflowId}
                      className="sa2-workflow-strip"
                      data-testid={`sa-workflow-strip-${strip.workflowId}`}
                    >
                      <div className="sa2-workflow-strip__head">
                        <span className="sa2-workflow-strip__label">
                          {strip.label}
                          <span className="sa2-workflow-strip__count">
                            {strip.completedCount}/{strip.steps.length}
                          </span>
                        </span>
                        <button
                          type="button"
                          className="sa2-ghost-btn"
                          onClick={() => {
                            const digest = strip.steps
                              .map((s, idx) => `${idx + 1}. ${s.owner?.displayLabel ?? s.mission.leadAssistantId} · ${s.mission.title} (${localizeMissionStatus(s.effectiveStatus, t)}): ${s.summary}`)
                              .join('\n');
                            onQuoteToChief(`${strip.label}（${strip.completedCount}/${strip.steps.length}）`, digest);
                          }}
                        >
                          汇总给 Super Agent
                        </button>
                      </div>
                      <div className="sa2-workflow-strip__steps">
                        {strip.steps.map((step, idx) => {
                          const glyph =
                            step.effectiveStatus === 'completed'
                              ? '✓'
                              : step.effectiveStatus === 'running'
                                ? '●'
                                : step.effectiveStatus === 'failed' || step.effectiveStatus === 'cancelled'
                                  ? '✗'
                                  : '○';
                          return (
                            <React.Fragment key={step.mission.id}>
                              {idx > 0 && (
                                <span className="sa2-workflow-strip__sep" aria-hidden="true">
                                  {strip.isParallel ? '‖' : '→'}
                                </span>
                              )}
                              <button
                                type="button"
                                className={`sa2-workflow-node sa2-workflow-node--${step.effectiveStatus}`}
                                data-testid={`sa-workflow-node-${step.mission.id}`}
                                title={`${step.mission.title} · 点击进入现场`}
                                onClick={() => onOpenLiveTarget({ type: 'mission', missionId: step.mission.id })}
                              >
                                <span className="sa2-workflow-node__glyph">{glyph}</span>
                                <span className="sa2-workflow-node__name">
                                  {step.owner?.displayLabel ?? step.mission.leadAssistantId}
                                </span>
                              </button>
                            </React.Fragment>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="sa2-card-stack">
                {filteredMissions.length === 0 ? (
                  <div className="sa2-empty-mini">
                    {missionCards.length === 0
                      ? '还没有派发记录。直接在左侧对话里给 Super Agent 下指令，或点右上角「派发」。'
                      : '当前筛选条件下暂无任务。'}
                  </div>
                ) : (
                  filteredMissions.map(({ mission, delegation, effectiveStatus, owner, summary, latestWorker }) => {
                    const isRunning = effectiveStatus === 'running';
                    const isQueuedRelay = effectiveStatus === 'planned';
                    const isRetryable = effectiveStatus === 'failed' || effectiveStatus === 'cancelled';
                    const upstreamMissions = (mission.dependsOnMissionIds ?? [])
                      .map((id) => missionById.get(id))
                      .filter((m): m is MissionRecord => Boolean(m));
                    const downstreamCount = downstreamCountByMission.get(mission.id) ?? 0;
                    const missionArtifactCount = artifactCountByMission?.get(mission.id) ?? 0;
                    return (
                      <article
                        key={mission.id}
                        className={`sa2-card ${isRunning ? 'sa2-card--running' : isRetryable ? 'sa2-card--failed' : ''}`}
                        data-testid={`sa-mission-card-${mission.id}`}
                      >
                        <div className="sa2-card-top">
                          <div className="sa2-card-meta">
                            <span className="sa2-owner-tag">
                              {owner ? (
                                <AssistantAvatar
                                  size={18}
                                  presetId={owner.avatarPresetId}
                                  emoji={owner.avatarEmoji}
                                  stableKey={owner.id}
                                  name={owner.name}
                                />
                              ) : (
                                <span
                                  className="sa2-mini-dot"
                                  style={{ background: 'var(--openbitfun-color-accent-primary)' }}
                                />
                              )}
                              {owner?.displayLabel ?? mission.leadAssistantId}
                            </span>
                            <span>· {formatRelativeTime(mission.updatedAt)}</span>
                            {downstreamCount > 0 && (
                              <span className="sa2-chain-suffix">· 后续 {downstreamCount} 项接力</span>
                            )}
                          </div>
                          <span className={statusPillClass(effectiveStatus)}>
                            {isQueuedRelay ? '待接力' : localizeMissionStatus(effectiveStatus, t)}
                          </span>
                        </div>

                        <h4 className="sa2-card-title">{mission.title}</h4>
                        {upstreamMissions.length > 0 && (
                          <div className="sa2-chain-hint" data-testid={`sa-mission-chain-${mission.id}`}>
                            <Link2 size={11} />
                            <span>{isQueuedRelay ? '等待前置完成：' : '接力自：'}</span>
                            {upstreamMissions.map((up, idx) => {
                              const upOwner = findAssistant(up.leadAssistantId);
                              return (
                                <React.Fragment key={up.id}>
                                  {idx > 0 && <span>、</span>}
                                  <button
                                    type="button"
                                    className="sa2-chain-link"
                                    onClick={() => onOpenLiveTarget({ type: 'mission', missionId: up.id })}
                                  >
                                    {upOwner ? `${upOwner.displayLabel} · ` : ''}
                                    {up.title}
                                  </button>
                                </React.Fragment>
                              );
                            })}
                          </div>
                        )}
                        <p className="sa2-card-summary sa2-card-summary--clamp" title={summary}>
                          {summary}
                        </p>

                        <div className="sa2-card-foot">
                          <span className="sa2-card-foot-left">
                            {owner?.engineLabel
                              ?? (delegation?.engine ? shortEngineBadge(delegation.engine) : '')
                              ?? (latestWorker ? shortEngineBadge(latestWorker.engine) : '')}
                          </span>
                          <div className="sa2-card-foot-actions">
                            {(isRunning || isQueuedRelay) && onCancelMission && (
                              <button
                                type="button"
                                className="sa2-ghost-btn sa2-ghost-btn--danger"
                                data-testid={`sa-mission-cancel-${mission.id}`}
                                disabled={busyAction === `cancel:${mission.id}`}
                                onClick={() => onCancelMission(mission.id)}
                                title="中止该任务"
                              >
                                <Square size={11} />
                                中止
                              </button>
                            )}
                            {isRetryable && onRetryMission && (
                              <button
                                type="button"
                                className="sa2-ghost-btn sa2-ghost-btn--accent"
                                data-testid={`sa-mission-retry-${mission.id}`}
                                disabled={busyAction === 'dispatch'}
                                onClick={() => onRetryMission(mission)}
                                title="使用同一目标重新派发"
                              >
                                <RotateCcw size={11} />
                                重试
                              </button>
                            )}
                            {isRetryable && onHideMission && (
                              <button
                                type="button"
                                className="sa2-icon-btn"
                                data-testid={`sa-mission-hide-${mission.id}`}
                                onClick={() => onHideMission(mission.id)}
                                title="从列表隐藏此失败记录"
                                aria-label="从列表隐藏此失败记录"
                              >
                                <EyeOff size={12} />
                              </button>
                            )}
                            {onOpenPreviewForMission && missionArtifactCount > 0 && (
                              <button
                                type="button"
                                className="sa2-ghost-btn"
                                data-testid={`sa-mission-preview-${mission.id}`}
                                onClick={() => onOpenPreviewForMission(mission.id)}
                              >
                                <Eye size={11} />
                                预览
                              </button>
                            )}
                            <button
                              type="button"
                              className="sa2-ghost-btn"
                              onClick={() => onQuoteToChief(`任务：${mission.title}`, `${mission.title}\n${summary}`)}
                            >
                              引用
                            </button>
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              data-testid={`sa-mission-live-${mission.id}`}
                              onClick={() => onOpenLiveTarget({ type: 'mission', missionId: mission.id })}
                            >
                              看现场
                            </Button>
                          </div>
                        </div>
                      </article>
                    );
                  })
                )}
                {hiddenCount > 0 && onRestoreHiddenMissions && (
                  <button
                    type="button"
                    className="sa2-restore-bar"
                    data-testid="sa-restore-hidden-btn"
                    onClick={onRestoreHiddenMissions}
                  >
                    已隐藏 {hiddenCount} 条历史记录 · 点击恢复显示
                  </button>
                )}
              </div>
            </section>

            {/* 3. Team Compact List */}
            <section className="sa2-section" data-testid="sa-team-section">
              <div className="sa2-section-head">
                <span className="sa2-section-title">助理团队（点一下直连现场 · 可微调画像）</span>
              </div>
              <div className="sa2-card-stack">
                {assistants.length === 0 ? (
                  <div className="sa2-empty-mini">暂无已启用的个人助理。</div>
                ) : (
                  assistants.map((assistant) => {
                    const isEditing = editingAssistantId === assistant.id;
                    const profile = assistant.profile;
                    const totalDone = profile?.totalCompleted ?? 0;
                    const totalFail = profile?.totalFailed ?? 0;
                    const modelShort = profile?.modelId
                      ? profile.modelId.split('/').pop() ?? profile.modelId
                      : '';
                    const focusTags = (profile?.activeFocus ?? []).slice(0, 3);
                    const specialtyTags = (profile?.specialties ?? []).slice(0, 3);
                    const hasTags = specialtyTags.length > 0 || focusTags.length > 0;
                    return (
                      <div key={assistant.id} className={`sa2-team-card ${isEditing ? 'is-editing' : ''}`}>
                        <div className="sa2-team-row">
                          <button
                            type="button"
                            className="sa2-team-row__trigger"
                            data-testid={`sa-team-row-${assistant.id}`}
                            onClick={() => onOpenLiveTarget({ type: 'assistant', assistantId: assistant.id })}
                          >
                            <div className="sa2-team-row__left">
                              <span className="sa2-team-row__avatar" aria-hidden="true">
                                <AssistantAvatar
                                  size={28}
                                  presetId={assistant.avatarPresetId}
                                  emoji={assistant.avatarEmoji}
                                  stableKey={assistant.id}
                                  name={assistant.name}
                                  status={
                                    assistant.status === 'running'
                                      ? 'running'
                                      : assistant.status === 'warn'
                                        ? 'attention'
                                        : 'idle'
                                  }
                                />
                              </span>
                              <div className="sa2-team-row__info">
                                <div className="sa2-team-row__name">
                                  <span>{assistant.displayLabel}</span>
                                  <span className={`sa2-dot sa2-dot--${assistant.status}`} />
                                  <span
                                    className="sa2-team-row__engine"
                                    title={profile?.modelId ? `${assistant.engineLabel} · ${profile.modelId}` : assistant.engineLabel}
                                  >
                                    {assistant.engineLabel}
                                    {modelShort ? ` · ${modelShort}` : ''}
                                  </span>
                                  {(totalDone > 0 || totalFail > 0) && (
                                    <span
                                      className="sa2-team-row__stats"
                                      title={`累计完成 ${totalDone} 次，失败 ${totalFail} 次`}
                                    >
                                      ✓{totalDone}
                                      {totalFail > 0 ? ` / ✗${totalFail}` : ''}
                                    </span>
                                  )}
                                </div>
                                <div className="sa2-team-row__sub">
                                  {assistant.status === 'running'
                                    ? assistant.currentTask
                                    : profile?.notes?.trim()
                                      || profile?.personaSummary?.trim()
                                      || assistant.specialty
                                      || '随时待命，点击直连 1v1 现场'}
                                </div>
                                {hasTags && assistant.status !== 'running' && (
                                  <div className="sa2-team-row__tags">
                                    {specialtyTags.map((tag) => (
                                      <span key={`sp-${tag}`} className="sa2-profile-tag">
                                        {tag}
                                      </span>
                                    ))}
                                    {focusTags
                                      .filter((f) => !specialtyTags.some((s) => s.toLowerCase() === f.toLowerCase()))
                                      .slice(0, 2)
                                      .map((tag) => (
                                        <span key={`fc-${tag}`} className="sa2-profile-tag sa2-profile-tag--focus">
                                          近期 · {tag}
                                        </span>
                                      ))}
                                  </div>
                                )}
                              </div>
                            </div>
                          </button>

                          <div className="sa2-team-row__right">
                            <span
                              className={`sa2-pill ${
                                assistant.status === 'running'
                                  ? 'sa2-pill--accent'
                                  : assistant.status === 'warn'
                                    ? 'sa2-pill--warn'
                                    : 'sa2-pill--muted'
                              }`}
                            >
                              {assistant.status === 'running'
                                ? '执行中'
                                : assistant.status === 'warn'
                                  ? `${assistant.pendingApprovalCount} 待拍板`
                                  : '空闲'}
                            </span>
                            {onUpdateAssistantProfile && (
                              <button
                                type="button"
                                className={`sa2-icon-btn ${isEditing ? 'is-active' : ''}`}
                                data-testid={`sa-team-edit-${assistant.id}`}
                                title="微调助理画像与选人备注"
                                aria-label={`编辑 ${assistant.displayLabel} 画像`}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  startEditingProfile(assistant);
                                }}
                              >
                                <Pencil size={12} />
                              </button>
                            )}
                          </div>
                        </div>

                        {isEditing && onUpdateAssistantProfile && (
                          <form
                            className="sa2-profile-editor"
                            data-testid={`sa-profile-editor-${assistant.id}`}
                            onSubmit={(e) => void handleSaveProfile(e, assistant)}
                          >
                            <label className="sa2-profile-field">
                              <span>擅长领域（逗号分隔）</span>
                              <input
                                type="text"
                                value={profileSpecialtiesDraft}
                                onChange={(e) => setProfileSpecialtiesDraft(e.target.value)}
                                placeholder="例如：Rust 架构、前端视觉、深度调研"
                              />
                            </label>
                            <label className="sa2-profile-field">
                              <span>近期聚焦（逗号分隔）</span>
                              <input
                                type="text"
                                value={profileFocusDraft}
                                onChange={(e) => setProfileFocusDraft(e.target.value)}
                                placeholder="例如：Super Agent、Shell v2 原型"
                              />
                            </label>
                            <label className="sa2-profile-field">
                              <span>选人备注（注入给 Super Agent 参考）</span>
                              <input
                                type="text"
                                value={profileNotesDraft}
                                onChange={(e) => setProfileNotesDraft(e.target.value)}
                                placeholder="例如：视觉打磨和交互体验优先派给他"
                              />
                            </label>
                            <div className="sa2-profile-editor__actions">
                              <button
                                type="button"
                                className="sa2-ghost-btn"
                                onClick={() => setEditingAssistantId(null)}
                                disabled={savingProfile}
                              >
                                取消
                              </button>
                              <Button
                                type="submit"
                                variant="primary"
                                size="xs"
                                disabled={savingProfile}
                                data-testid={`sa-profile-save-${assistant.id}`}
                              >
                                <Check size={12} />
                                {savingProfile ? '保存中…' : '保存画像'}
                              </Button>
                            </div>
                          </form>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </section>
          </>
        )}

        {rightTab === 'alerts' && (
          <>
            {interruptedWorkers.length > 0 && (
              <section className="sa2-section">
                <div className="sa2-section-head">
                  <span className="sa2-section-title">
                    中断待恢复 <span className="sa2-badge sa2-badge--warn">{interruptedWorkers.length}</span>
                  </span>
                </div>
                <div className="sa2-card-stack">
                  {interruptedWorkers.map((worker: WorkerRunRecord) => {
                    const owner = findAssistant(worker.leadAssistantId);
                    return (
                      <article key={worker.id} className="sa2-card sa2-card--alert">
                        <div className="sa2-card-top">
                          <div className="sa2-card-meta">
                            <span className="sa2-owner-tag">
                              <span className="sa2-mini-dot" style={{ background: owner?.color ?? '#d97706' }} />
                              {owner?.displayLabel ?? worker.leadAssistantId}
                            </span>
                            <span>· {shortEngineBadge(worker.engine)}</span>
                          </div>
                          <span className="sa2-pill sa2-pill--warn">已中断</span>
                        </div>
                        <h4 className="sa2-card-title">{worker.title}</h4>
                        <div className="sa2-recovery-row">
                          <Select
                            size="sm"
                            options={engineOverrideOptions}
                            value={overrideEngineByWorker[worker.id] ?? ''}
                            onValueChange={(val) =>
                              setOverrideEngineByWorker((prev) => ({
                                ...prev,
                                [worker.id]: normalizeSelect(val),
                              }))
                            }
                          />
                          <Button
                            type="button"
                            variant="primary"
                            size="xs"
                            disabled={busyAction === `resume:${worker.id}`}
                            onClick={() => onResumeWorker(worker.id, overrideEngineByWorker[worker.id])}
                          >
                            继续执行
                          </Button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
            )}

            <section className="sa2-section">
              <div className="sa2-section-head">
                <span className="sa2-section-title">主动巡检与提醒</span>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busyAction === 'patrol'}
                  onClick={onRunPatrol}
                >
                  <RefreshCw size={12} />
                  立即巡检
                </Button>
              </div>
              <div className="sa2-card-stack">
                {allAlerts.length === 0 ? (
                  <div className="sa2-empty-mini">当前风平浪静，暂无异常提醒。</div>
                ) : (
                  allAlerts.map((alert: ProactiveAlert) => (
                    <article key={alert.id} className="sa2-card sa2-card--alert">
                      <div className="sa2-card-top">
                        <span className="sa2-card-meta">
                          {localizeAlertKind(alert.kind, t)} · {formatRelativeTime(alert.createdAt)}
                        </span>
                        <span className="sa2-pill sa2-pill--warn">
                          {alert.requiresUserApproval ? '需确认' : '提醒'}
                        </span>
                      </div>
                      <h4 className="sa2-card-title">{alert.title}</h4>
                      <p className="sa2-card-summary">{alert.summary}</p>
                      <div className="sa2-card-foot">
                        <span />
                        <div className="sa2-card-foot-actions">
                          <button
                            type="button"
                            className="sa2-ghost-btn"
                            disabled={busyAction === `alert:${alert.id}`}
                            onClick={() => onDismissAlert(alert.id, 3600)}
                          >
                            稍后
                          </button>
                          <button
                            type="button"
                            className="sa2-ghost-btn"
                            disabled={busyAction === `alert:${alert.id}`}
                            onClick={() => onDismissAlert(alert.id)}
                          >
                            忽略
                          </button>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() => onQuoteToChief(`提醒：${alert.title}`, `${alert.title}\n${alert.summary}`)}
                          >
                            转给总管
                          </Button>
                        </div>
                      </div>
                    </article>
                  ))
                )}
              </div>
            </section>
          </>
        )}

        {rightTab === 'memory' && (
          <section className="sa2-section">
            <form className="sa2-search-form" onSubmit={handleMemorySubmit}>
              <div className="sa2-search-box">
                <Search size={13} className="sa2-search-box__icon" />
                <input
                  type="text"
                  value={memoryQuery}
                  onChange={(e) => setMemoryQuery(e.target.value)}
                  placeholder="搜索跨助理沉淀的决策、偏好与脉络…"
                  data-testid="sa-memory-search-input"
                />
                {memoryQuery && (
                  <button
                    type="button"
                    className="sa2-icon-btn"
                    onClick={() => {
                      setMemoryQuery('');
                      onClearMemorySearch();
                    }}
                    aria-label="清空搜索"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
              <Button type="submit" variant="outline" size="xs" disabled={searching}>
                {searching ? '检索中…' : '检索'}
              </Button>
            </form>

            <div className="sa2-memory-meta-bar">
              <label className="sa2-check-label">
                <input
                  type="checkbox"
                  checked={includeSuperseded}
                  onChange={(e) => setIncludeSuperseded(e.target.checked)}
                />
                <span>包含已替代条目</span>
              </label>
              <span className="sa2-ops-summary">
                {overview?.vectorConfig.enabled ? '混合检索已开启' : 'FTS5 全文检索'}
              </span>
            </div>

            {searchResult ? (
              <div className="sa2-card-stack">
                {searchResult.hits.length === 0 ? (
                  <div className="sa2-empty-mini">没有匹配「{searchResult.query}」的全局记忆。</div>
                ) : (
                  searchResult.hits.map(({ entry, matchedBy }) => {
                    const owner = findAssistant(entry.assistantId);
                    return (
                      <article key={entry.id} className="sa2-card">
                        <div className="sa2-card-top">
                          <div className="sa2-card-meta">
                            <span className="sa2-owner-tag">
                              <span className="sa2-mini-dot" style={{ background: owner?.color ?? '#64748b' }} />
                              来自 {owner?.displayLabel ?? entry.assistantId}
                            </span>
                            <span>· {formatRelativeTime(entry.updatedAt)}</span>
                          </div>
                          <span className="sa2-pill sa2-pill--muted">{matchedBy}</span>
                        </div>
                        <h4 className="sa2-card-title">{entry.title}</h4>
                        <p className="sa2-card-summary">{entry.summary}</p>
                        {entry.tags.length > 0 && (
                          <div className="sa2-tag-row">
                            {entry.tags.slice(0, 5).map((tag) => (
                              <span key={tag} className="sa2-tag">#{tag}</span>
                            ))}
                          </div>
                        )}
                        <div className="sa2-card-foot">
                          <span className="sa2-card-foot-left">
                            {localizeMemoryStatus(entry.status, t)}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() => onQuoteToChief(`记忆：${entry.title}`, `${entry.title}\n${entry.summary}`)}
                          >
                            引用到左对话
                          </Button>
                        </div>
                      </article>
                    );
                  })
                )}
              </div>
            ) : (
              <div className="sa2-card-stack">
                {recentTimeline.length === 0 ? (
                  <div className="sa2-empty-mini">
                    尚未沉淀跨助理全局记忆。各助理完成任务或对话冷却后会自动汇总到这里。
                  </div>
                ) : (
                  recentTimeline.slice(0, 20).map((entry) => {
                    const owner = findAssistant(entry.assistantId);
                    return (
                      <article key={entry.id} className="sa2-card">
                        <div className="sa2-card-top">
                          <div className="sa2-card-meta">
                            <span className="sa2-owner-tag">
                              <span className="sa2-mini-dot" style={{ background: owner?.color ?? '#64748b' }} />
                              来自 {owner?.displayLabel ?? entry.assistantId}
                            </span>
                            <span>· {formatRelativeTime(entry.updatedAt)}</span>
                          </div>
                          <span className="sa2-pill sa2-pill--muted">
                            {localizeMemoryTrack(entry.track, t)}
                          </span>
                        </div>
                        <h4 className="sa2-card-title">{entry.title}</h4>
                        <p className="sa2-card-summary">{entry.summary}</p>
                        {entry.tags.length > 0 && (
                          <div className="sa2-tag-row">
                            {entry.tags.slice(0, 5).map((tag) => (
                              <span key={tag} className="sa2-tag">#{tag}</span>
                            ))}
                          </div>
                        )}
                        <div className="sa2-card-foot">
                          <span className="sa2-card-foot-left">{localizeMemoryStatus(entry.status, t)}</span>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() => onQuoteToChief(`记忆：${entry.title}`, `${entry.title}\n${entry.summary}`)}
                          >
                            引用到左对话
                          </Button>
                        </div>
                      </article>
                    );
                  })
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
};

export default SuperAgentOpsPanel;
