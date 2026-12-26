import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, History, List, Maximize2, Minimize2, Plus, Workflow } from 'lucide-react';
import type {
  ApprovalItem,
  ChiefMemorySearchResponse,
  DelegationRecord,
  DispatchMissionRequest,
  FreezeWorkflowDraftRequest,
  MissionRecord,
  RedoMissionRequest,
  SendBackMissionRequest,
  SuperAgentOverview,
  UpdateAssistantProfileRequest,
  UpsertWorkflowDraftRequest,
  WorkflowDraftRecord,
} from '@/core/super-agent';
import { notificationService } from '@/shared/notification-system';
import type { DispatchSettingsSeed } from './ExecutionSettings';
import type { ProjectRepoOption } from './DispatchMissionModal';
import SuperAgentPreviewPane from './SuperAgentPreviewPane';
import SuperAgentApprovalsSection from './SuperAgentApprovalsSection';
import SuperAgentTeamStrip from './SuperAgentTeamStrip';
import SuperAgentMissionCanvas, {
  buildTemplateDraft,
  type DraftTemplateKind,
} from './SuperAgentMissionCanvas';
import { collectCanvasScopes } from './superAgentMissionCanvasLayout';
import SuperAgentMissionsSection, {
  type MissionCardItem,
  type WorkflowStripItem,
} from './SuperAgentMissionsSection';
import SuperAgentTeamSection from './SuperAgentTeamSection';
import SuperAgentAlertsSection from './SuperAgentAlertsSection';
import SuperAgentMemorySection from './SuperAgentMemorySection';
import type { SuperAgentArtifact } from './superAgentArtifacts';
import {
  deriveMissionEffectiveStatus,
  humanizeMissionSummary,
  matchesAssistantId,
  type AssistantViewItem,
  type LiveTarget,
  type RightOpsTab,
} from './superAgentViewModel';

export interface SuperAgentOpsPanelProps {
  overview: SuperAgentOverview | null;
  assistants: AssistantViewItem[];
  assistantLookup?: AssistantViewItem[];
  projectRepos?: ProjectRepoOption[];
  hiddenMissionIds?: string[];
  rightTab: RightOpsTab;
  onRightTabChange: (tab: RightOpsTab) => void;
  boardViewMode?: 'canvas' | 'list';
  onBoardViewModeChange?: (mode: 'canvas' | 'list') => void;
  artifacts?: SuperAgentArtifact[];
  artifactCountByMission?: Map<string, number>;
  selectedArtifactId?: string | null;
  previewAssistantFilterId?: string | null;
  onPreviewAssistantFilterChange?: (assistantId: string | null) => void;
  isActive?: boolean;
  isDraggingSplit?: boolean;
  rightExpanded?: boolean;
  onToggleRightExpanded?: () => void;
  onSelectArtifact?: (id: string) => void;
  onPinPreviewTarget?: (target: string) => void;
  onUnpinPreviewTarget?: (pinId: string) => void;
  dismissedArtifactCount?: number;
  onDismissArtifact?: (artifactId: string) => void;
  onRestoreDismissedArtifacts?: () => void;
  busyAction: string | null;
  searching: boolean;
  searchResult: ChiefMemorySearchResponse | null;
  steerDrafts?: Partial<Record<string, string>>;
  onSteerDraftChange?: (workerId: string, value: string) => void;
  onClearSteerDraft?: (workerId: string, expected: string) => void;
  onOpenLiveTarget: (target: LiveTarget) => void;
  onOpenPreviewForMission?: (missionId: string, approvalId?: string) => void;
  onOpenPreviewForAssistant?: (assistantId: string) => void;
  onQuoteToChief: (label: string, text?: string) => void;
  onApproveSingle: (item: ApprovalItem, decision: 'approve' | 'reject') => void;
  onApproveAll: (items: ApprovalItem[]) => void;
  onResumeWorker: (workerId: string, overrideEngine?: string) => void;
  onSteerWorker?: (workerId: string, content: string) => Promise<boolean>;
  onCancelMission?: (missionId: string) => void;
  onRetryMission?: (mission: MissionRecord) => void;
  onConfigureDispatch?: (seed: DispatchSettingsSeed) => void;
  onDispatchFollowUp?: (request: DispatchMissionRequest) => Promise<void>;
  onUpsertWorkflowDraft?: (request: UpsertWorkflowDraftRequest) => Promise<WorkflowDraftRecord>;
  onDiscardWorkflowDraft?: (draftId: string) => Promise<boolean>;
  onLaunchWorkflowDraft?: (draftId: string) => Promise<{ workflowId: string } | undefined>;
  onFreezeWorkflowDraft?: (request: FreezeWorkflowDraftRequest) => Promise<WorkflowDraftRecord>;
  onRedoMission?: (request: RedoMissionRequest) => Promise<unknown>;
  onSendBackMission?: (request: SendBackMissionRequest) => Promise<unknown>;
  onHideMission?: (missionId: string) => void;
  onClearFailedMissions?: (missionIds: string[]) => void;
  onRestoreHiddenMissions?: () => void;
  onRunPatrol: () => void;
  onDismissAlert: (alertId: string, snoozeSecs?: number) => void;
  onSearchMemory: (query: string, includeSuperseded: boolean) => void;
  onClearMemorySearch: () => void;
  onUpdateAssistantProfile?: (request: UpdateAssistantProfileRequest) => Promise<void>;
}

const SuperAgentOpsPanel: React.FC<SuperAgentOpsPanelProps> = ({
  overview,
  assistants,
  assistantLookup,
  projectRepos = [],
  hiddenMissionIds = [],
  rightTab,
  onRightTabChange,
  boardViewMode: controlledBoardViewMode,
  onBoardViewModeChange,
  artifacts = [],
  artifactCountByMission,
  selectedArtifactId = null,
  previewAssistantFilterId = null,
  onPreviewAssistantFilterChange,
  isActive = true,
  isDraggingSplit = false,
  rightExpanded = false,
  onToggleRightExpanded,
  onSelectArtifact,
  onPinPreviewTarget,
  onUnpinPreviewTarget,
  dismissedArtifactCount = 0,
  onDismissArtifact,
  onRestoreDismissedArtifacts,
  busyAction,
  searching,
  searchResult,
  steerDrafts = {},
  onSteerDraftChange,
  onClearSteerDraft,
  onOpenLiveTarget,
  onOpenPreviewForMission,
  onOpenPreviewForAssistant,
  onQuoteToChief,
  onApproveSingle,
  onApproveAll,
  onResumeWorker,
  onSteerWorker,
  onCancelMission,
  onRetryMission,
  onConfigureDispatch,
  onDispatchFollowUp,
  onUpsertWorkflowDraft,
  onDiscardWorkflowDraft,
  onLaunchWorkflowDraft,
  onFreezeWorkflowDraft,
  onRedoMission,
  onSendBackMission,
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
  const [selectedTeamAssistantId, setSelectedTeamAssistantId] = useState<string | null>(null);
  const [internalBoardViewMode, setInternalBoardViewMode] = useState<'canvas' | 'list'>('canvas');
  const boardViewMode = controlledBoardViewMode ?? internalBoardViewMode;
  const setBoardViewMode = onBoardViewModeChange ?? setInternalBoardViewMode;

  const allWorkers = useMemo(() => overview?.workers ?? [], [overview?.workers]);
  const allMissions = useMemo(() => overview?.missions ?? [], [overview?.missions]);
  const allDelegations = useMemo(() => overview?.delegations ?? [], [overview?.delegations]);
  const allWorkflowDrafts = useMemo(() => overview?.workflowDrafts ?? [], [overview?.workflowDrafts]);
  const allApprovals = useMemo(() => overview?.pendingApprovals ?? [], [overview?.pendingApprovals]);
  const allAlerts = overview?.activeAlerts ?? [];
  const recentTimeline = overview?.recentTimeline ?? [];

  const lookupPool = assistantLookup ?? assistants;
  const hiddenSet = useMemo(() => new Set(hiddenMissionIds), [hiddenMissionIds]);

  const delegationsByMission = useMemo(
    () => new Map<string, DelegationRecord>(allDelegations.map((d) => [d.missionId, d])),
    [allDelegations],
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

  const findAssistant = useCallback(
    (candidateId: string): AssistantViewItem | undefined =>
      lookupPool.find((a) => matchesAssistantId(candidateId, a)),
    [lookupPool],
  );

  const artifactCountByAssistant = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of artifacts) {
      if (!item.assistantId) continue;
      const owner = lookupPool.find((a) => matchesAssistantId(item.assistantId, a));
      const key = owner?.id ?? item.assistantId;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [artifacts, lookupPool]);

  const pendingApprovals = useMemo(
    () => allApprovals.filter((a) => a.status === 'pending' || a.status === 'applying' || a.status === 'needs_review'),
    [allApprovals],
  );

  const interruptedWorkers = useMemo(
    () => allWorkers.filter((w) => w.status === 'interrupted' && !w.supersededBy),
    [allWorkers],
  );

  const allMissionCards = useMemo<MissionCardItem[]>(() => {
    return allMissions
      .map((mission) => {
        const delegation = delegationsByMission.get(mission.id);
        const effectiveStatus = deriveMissionEffectiveStatus(mission, allWorkers, delegation, allApprovals);
        const owner = findAssistant(mission.leadAssistantId);
        const summary = humanizeMissionSummary(mission, allWorkers, delegation);
        const latestWorker = allWorkers.find((w) => w.missionId === mission.id && !w.supersededBy);
        const isTerminalHidden =
          hiddenSet.has(mission.id)
          && (
            effectiveStatus === 'failed'
            || effectiveStatus === 'cancelled'
            || effectiveStatus === 'completed'
            || effectiveStatus === 'interrupted'
          );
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
  }, [allApprovals, allMissions, allWorkers, delegationsByMission, findAssistant, hiddenSet]);

  const missionCards = useMemo(
    () => allMissionCards.filter((item) => !item.isTerminalHidden),
    [allMissionCards],
  );
  const hiddenCount = allMissionCards.length - missionCards.length;

  const runningCount = useMemo(
    () => missionCards.filter((m) => m.effectiveStatus === 'running').length,
    [missionCards],
  );
  const completedCount = useMemo(
    () => missionCards.filter((m) => m.effectiveStatus === 'completed').length,
    [missionCards],
  );

  const selectedTeamAssistant = useMemo(
    () => (selectedTeamAssistantId ? assistants.find((a) => a.id === selectedTeamAssistantId) : undefined),
    [assistants, selectedTeamAssistantId],
  );

  // Group multi-step workflows (serial relays & parallel races) into compact linear strips.
  const workflowStrips = useMemo<WorkflowStripItem[]>(() => {
    const groups = new Map<string, MissionCardItem[]>();
    for (const card of missionCards) {
      const wfId = card.mission.workflowId?.trim();
      if (!wfId) continue;
      const list = groups.get(wfId);
      if (list) list.push(card);
      else groups.set(wfId, [card]);
    }
    const strips: WorkflowStripItem[] = [];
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

  const canvasScopes = useMemo(
    () =>
      collectCanvasScopes({
        missions: allMissions,
        workers: allWorkers,
        delegations: allDelegations,
        approvals: allApprovals,
        workflowDrafts: allWorkflowDrafts,
        hiddenMissionIds,
        assistantLookup: lookupPool,
        artifactCountByMission,
      }),
    [
      allApprovals,
      allDelegations,
      allMissions,
      allWorkers,
      allWorkflowDrafts,
      artifactCountByMission,
      hiddenMissionIds,
      lookupPool,
    ],
  );

  const [activeCanvasScopeId, setActiveCanvasScopeId] = useState<string | null>(null);
  const [templateMenuOpen, setTemplateMenuOpen] = useState(false);
  const templateMenuRef = useRef<HTMLDivElement | null>(null);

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

  const handleCreateDraftFromHeader = useCallback(
    async (kind: DraftTemplateKind) => {
      setTemplateMenuOpen(false);
      if (!onUpsertWorkflowDraft) return;
      try {
        const req = buildTemplateDraft(kind, assistants, projectRepos[0]);
        const created = await onUpsertWorkflowDraft(req);
        setActiveCanvasScopeId(`draft:${created.id}`);
        if (boardViewMode !== 'canvas') {
          setBoardViewMode('canvas');
        }
      } catch (error) {
        notificationService.error(error instanceof Error ? error.message : '创建规划草案失败');
      }
    },
    [assistants, boardViewMode, onUpsertWorkflowDraft, projectRepos, setBoardViewMode],
  );

  const opsSummaryText = useMemo(() => {
    const draftCount = allWorkflowDrafts.filter((d) => d.status === 'draft').length;
    if (runningCount > 0) return `${runningCount} 项进行中`;
    if (pendingApprovals.length > 0) return `${pendingApprovals.length} 项待拍板`;
    if (draftCount > 0) return `${draftCount} 项待启动规划`;
    if (completedCount > 0) return `${completedCount} 项已完成`;
    return `${assistants.length} 位助理待命`;
  }, [allWorkflowDrafts, assistants.length, completedCount, pendingApprovals.length, runningCount]);

  const alertBadgeCount = allAlerts.length + interruptedWorkers.length;
  const isCanvasBoard = rightTab === 'board' && boardViewMode === 'canvas';
  const isListBoard = rightTab === 'board' && boardViewMode === 'list';

  // The host returns only a recent window of terminal missions; surface the
  // real ledger size instead of silently truncating history.
  const historyTruncation = useMemo(() => {
    const totals = overview?.historyTotals;
    if (!totals?.missions) return null;
    const shown = allMissions.length;
    return totals.missions > shown ? { shown, total: totals.missions } : null;
  }, [overview?.historyTotals, allMissions.length]);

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
          {isCanvasBoard ? (
            <>
              <button
                type="button"
                className="sa2-ops-tool-btn"
                data-testid="sa-workbench-view-list"
                onClick={() => setBoardViewMode('list')}
                title="切换到全部任务列表"
                aria-label="切换到全部任务列表"
              >
                <List size={14} />
                <span>列表</span>
              </button>
              {onToggleRightExpanded && (
                <button
                  type="button"
                  className="sa2-ops-icon-btn"
                  data-testid="sa-canvas-expand-btn"
                  onClick={onToggleRightExpanded}
                  title={rightExpanded ? '恢复默认分栏' : '宽屏展开画布'}
                  aria-label={rightExpanded ? '恢复默认分栏' : '宽屏展开画布'}
                >
                  {rightExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                </button>
              )}
              <span className="sa2-ops-tabs__sep" />
              <div className="sa2-mc-template-wrap" ref={templateMenuRef}>
                <button
                  type="button"
                  className="sa2-mc-action-btn sa2-mc-action-btn--primary"
                  data-testid="sa-canvas-new-plan-btn"
                  onClick={() => setTemplateMenuOpen((v) => !v)}
                  disabled={busyAction?.startsWith('draft:')}
                >
                  <Plus size={13} />
                  <span>新建规划</span>
                  <ChevronDown size={12} />
                </button>
                {templateMenuOpen && (
                  <div className="sa2-mc-template-menu" data-testid="sa-canvas-template-menu">
                    <button type="button" onClick={() => void handleCreateDraftFromHeader('blank')}>
                      <strong>空白自由画布</strong>
                      <span>从 1 张卡片起步，从底栏拖助理即可搭建</span>
                    </button>
                    <button type="button" onClick={() => void handleCreateDraftFromHeader('implement_review')}>
                      <strong>实现 + 独立挑刺</strong>
                      <span>主程实现完成后，自动接力另一位助理挑刺</span>
                    </button>
                    <button type="button" onClick={() => void handleCreateDraftFromHeader('parallel_race')}>
                      <strong>多模型赛马</strong>
                      <span>2 路异构助理并行出方案，尾部汇总对比</span>
                    </button>
                    <button type="button" onClick={() => void handleCreateDraftFromHeader('three_stage_relay')}>
                      <strong>三段接力</strong>
                      <span>调研规划 → 编码实现 → 独立验收</span>
                    </button>
                  </div>
                )}
              </div>
            </>
          ) : isListBoard ? (
            <>
              <button
                type="button"
                className="sa2-mc-action-btn"
                data-testid="sa-workbench-view-canvas"
                onClick={() => setBoardViewMode('canvas')}
              >
                <Workflow size={13} />
                <span>返回画布</span>
              </button>
              {onToggleRightExpanded && (
                <button
                  type="button"
                  className="sa2-ops-icon-btn"
                  onClick={onToggleRightExpanded}
                  title={rightExpanded ? '恢复默认分栏' : '宽屏展开'}
                  aria-label={rightExpanded ? '恢复默认分栏' : '宽屏展开'}
                >
                  {rightExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                </button>
              )}
            </>
          ) : rightTab === 'preview' && onToggleRightExpanded ? (
            <button
              type="button"
              className="sa2-ops-icon-btn"
              data-testid="sa-preview-expand-btn"
              onClick={onToggleRightExpanded}
              title={rightExpanded ? '恢复默认分栏' : '宽屏预览'}
              aria-label={rightExpanded ? '恢复默认分栏' : '宽屏预览'}
            >
              {rightExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          ) : (
            <span className="sa2-ops-summary">{opsSummaryText}</span>
          )}
        </div>
      </div>

      {rightTab === 'board' && historyTruncation && (
        <div className="sa2-history-notice" data-testid="sa-history-truncated-banner" role="note">
          <History size={13} className="sa2-history-notice__icon" aria-hidden="true" />
          <span className="sa2-history-notice__text">
            {t('superAgent.mc.historyTruncatedNotice', {
              shown: historyTruncation.shown,
              total: historyTruncation.total,
            })}
          </span>
          {isCanvasBoard && (
            <button
              type="button"
              className="sa2-history-notice__browse"
              data-testid="sa-history-truncated-browse"
              onClick={() => setBoardViewMode('list')}
            >
              {t('superAgent.mc.historyTruncatedBrowseList')}
            </button>
          )}
        </div>
      )}

      <div
        className={`sa2-ops-body ${
          rightTab === 'preview'
            ? 'sa2-ops-body--preview'
            : isCanvasBoard
              ? 'sa2-ops-body--canvas'
              : ''
        }`}
      >
        {rightTab === 'preview' && (
          <SuperAgentPreviewPane
            artifacts={artifacts}
            overview={overview}
            assistants={lookupPool}
            selectedArtifactId={selectedArtifactId}
            assistantFilterId={previewAssistantFilterId}
            onAssistantFilterChange={onPreviewAssistantFilterChange}
            isActive={isActive}
            isDraggingSplit={isDraggingSplit}
            busyAction={busyAction}
            onSelectArtifact={(id) => onSelectArtifact?.(id)}
            onPinTarget={(target) => onPinPreviewTarget?.(target)}
            onUnpinTarget={(pinId) => onUnpinPreviewTarget?.(pinId)}
            dismissedCount={dismissedArtifactCount}
            onDismissArtifact={onDismissArtifact}
            onRestoreDismissedArtifacts={onRestoreDismissedArtifacts}
            onQuoteToChief={onQuoteToChief}
            onOpenLiveTarget={onOpenLiveTarget}
            onApproveSingle={onApproveSingle}
          />
        )}

        {/* Keep the canvas mounted across tab switches and the live pane so the
            focused scope, hand-dragged node coordinates, expanded workers and
            camera survive; CSS only toggles its visibility. */}
        <div className="sa2-keep-slot" hidden={!isCanvasBoard}>
          <SuperAgentMissionCanvas
            scopes={canvasScopes}
            activeScopeId={activeCanvasScopeId}
            onActiveScopeChange={setActiveCanvasScopeId}
            pendingApprovals={pendingApprovals}
            onApproveAll={onApproveAll}
            assistants={assistants}
            assistantLookup={lookupPool}
            projectRepos={projectRepos}
            selectedAssistant={selectedTeamAssistant}
            onSelectAssistant={setSelectedTeamAssistantId}
            onOpenPreviewForAssistant={onOpenPreviewForAssistant}
            artifactCountByAssistant={artifactCountByAssistant}
            rightExpanded={rightExpanded}
            onToggleRightExpanded={onToggleRightExpanded}
            viewMode={boardViewMode}
            onViewModeChange={setBoardViewMode}
            busyAction={busyAction}
            steerDrafts={steerDrafts}
            onSteerDraftChange={(workerId, value) => onSteerDraftChange?.(workerId, value)}
            onClearSteerDraft={(workerId, expected) => onClearSteerDraft?.(workerId, expected)}
            onOpenLiveTarget={onOpenLiveTarget}
            onOpenPreviewForMission={onOpenPreviewForMission}
            onQuoteToChief={onQuoteToChief}
            onApproveSingle={onApproveSingle}
            onResumeWorker={onResumeWorker}
            onSteerWorker={onSteerWorker}
            onCancelMission={onCancelMission}
            onRetryMission={onRetryMission}
            onConfigureDispatch={onConfigureDispatch}
            onDispatchFollowUp={onDispatchFollowUp}
            onUpsertWorkflowDraft={onUpsertWorkflowDraft}
            onDiscardWorkflowDraft={onDiscardWorkflowDraft}
            onLaunchWorkflowDraft={onLaunchWorkflowDraft}
            onFreezeWorkflowDraft={onFreezeWorkflowDraft}
            onRedoMission={onRedoMission}
            onSendBackMission={onSendBackMission}
          />
        </div>

        {rightTab === 'board' && boardViewMode === 'list' && (
          <>
            <SuperAgentApprovalsSection
              pendingApprovals={pendingApprovals}
              findAssistant={findAssistant}
              busyAction={busyAction}
              onOpenLiveTarget={onOpenLiveTarget}
              onOpenPreviewForMission={onOpenPreviewForMission}
              onQuoteToChief={onQuoteToChief}
              onApproveSingle={onApproveSingle}
              onApproveAll={onApproveAll}
            />

            <SuperAgentTeamStrip
              assistants={assistants}
              selectedAssistantId={selectedTeamAssistant?.id ?? null}
              onSelectAssistant={setSelectedTeamAssistantId}
              onOpenLiveTarget={onOpenLiveTarget}
              onOpenPreviewForAssistant={onOpenPreviewForAssistant}
              artifactCountByAssistant={artifactCountByAssistant}
            />

            <SuperAgentMissionsSection
              missionCards={missionCards}
              hiddenCount={hiddenCount}
              workflowStrips={workflowStrips}
              missionById={missionById}
              downstreamCountByMission={downstreamCountByMission}
              artifactCountByMission={artifactCountByMission}
              selectedAssistant={selectedTeamAssistant}
              findAssistant={findAssistant}
              busyAction={busyAction}
              viewMode={boardViewMode}
              onViewModeChange={setBoardViewMode}
              onOpenLiveTarget={onOpenLiveTarget}
              onOpenPreviewForMission={onOpenPreviewForMission}
              onQuoteToChief={onQuoteToChief}
              onResumeWorker={onResumeWorker}
              onCancelMission={onCancelMission}
              onRetryMission={onRetryMission}
              onRedoMission={onRedoMission}
              onSendBackMission={onSendBackMission}
              onHideMission={onHideMission}
              onClearFailedMissions={onClearFailedMissions}
              onRestoreHiddenMissions={onRestoreHiddenMissions}
            />

            <SuperAgentTeamSection
              assistants={assistants}
              onOpenLiveTarget={onOpenLiveTarget}
              onUpdateAssistantProfile={onUpdateAssistantProfile}
            />
          </>
        )}

        {rightTab === 'alerts' && (
          <SuperAgentAlertsSection
            interruptedWorkers={interruptedWorkers}
            alerts={allAlerts}
            findAssistant={findAssistant}
            busyAction={busyAction}
            onResumeWorker={onResumeWorker}
            onCancelMission={onCancelMission}
            onRunPatrol={onRunPatrol}
            onDismissAlert={onDismissAlert}
            onQuoteToChief={onQuoteToChief}
          />
        )}

        {rightTab === 'memory' && (
          <SuperAgentMemorySection
            vectorEnabled={Boolean(overview?.vectorConfig.enabled)}
            searching={searching}
            searchResult={searchResult}
            recentTimeline={recentTimeline}
            findAssistant={findAssistant}
            onSearchMemory={onSearchMemory}
            onClearMemorySearch={onClearMemorySearch}
            onQuoteToChief={onQuoteToChief}
          />
        )}
      </div>
    </div>
  );
};

export default SuperAgentOpsPanel;
