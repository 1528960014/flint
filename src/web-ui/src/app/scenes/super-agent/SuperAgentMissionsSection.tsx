import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Archive,
  Eye,
  EyeOff,
  Link2,
  List,
  RotateCcw,
  Square,
  Trash2,
  Workflow,
} from 'lucide-react';
import { Button } from '@openbitfun/ui';
import { MissionReasonDialog, type MissionReasonAction } from './MissionReasonDialog';
import { DelegationProgressLine } from './DelegationProgressLine';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import {
  localizeMissionStatus,
  type DelegationRecord,
  type MissionRecord,
  type RedoMissionRequest,
  type SendBackMissionRequest,
  type WorkerRunRecord,
} from '@/core/super-agent';
import {
  formatRelativeTime,
  matchesAssistantId,
  shortEngineBadge,
  type AssistantViewItem,
  type LiveTarget,
  type MissionFilter,
} from './superAgentViewModel';

export interface MissionCardItem {
  mission: MissionRecord;
  delegation: DelegationRecord | undefined;
  effectiveStatus: MissionRecord['status'];
  owner: AssistantViewItem | undefined;
  summary: string;
  latestWorker: WorkerRunRecord | undefined;
  isTerminalHidden: boolean;
}

export interface WorkflowStripItem {
  workflowId: string;
  isParallel: boolean;
  label: string;
  steps: MissionCardItem[];
  completedCount: number;
  latestUpdatedAt: number;
}

export interface SuperAgentMissionsSectionProps {
  missionCards: MissionCardItem[];
  hiddenCount: number;
  workflowStrips: WorkflowStripItem[];
  missionById: Map<string, MissionRecord>;
  downstreamCountByMission: Map<string, number>;
  artifactCountByMission?: Map<string, number>;
  selectedAssistant?: AssistantViewItem;
  findAssistant: (candidateId: string) => AssistantViewItem | undefined;
  busyAction: string | null;
  viewMode?: 'canvas' | 'list';
  onViewModeChange?: (mode: 'canvas' | 'list') => void;
  onOpenLiveTarget: (target: LiveTarget) => void;
  onOpenPreviewForMission?: (missionId: string, approvalId?: string) => void;
  onQuoteToChief: (label: string, text?: string) => void;
  onResumeWorker?: (workerId: string, overrideEngine?: string) => void;
  onCancelMission?: (missionId: string) => void;
  onRetryMission?: (mission: MissionRecord) => void;
  onRedoMission?: (request: RedoMissionRequest) => Promise<unknown>;
  onSendBackMission?: (request: SendBackMissionRequest) => Promise<unknown>;
  onHideMission?: (missionId: string) => void;
  onClearFailedMissions?: (missionIds: string[]) => void;
  onRestoreHiddenMissions?: () => void;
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

const SuperAgentMissionsSection: React.FC<SuperAgentMissionsSectionProps> = ({
  missionCards,
  hiddenCount,
  workflowStrips,
  missionById,
  downstreamCountByMission,
  artifactCountByMission,
  selectedAssistant,
  findAssistant,
  busyAction,
  viewMode,
  onViewModeChange,
  onOpenLiveTarget,
  onOpenPreviewForMission,
  onQuoteToChief,
  onResumeWorker,
  onCancelMission,
  onRetryMission,
  onRedoMission,
  onSendBackMission,
  onHideMission,
  onClearFailedMissions,
  onRestoreHiddenMissions,
}) => {
  const { t } = useTranslation('scenes/profile');
  const [reasonAction, setReasonAction] = useState<MissionReasonAction | null>(null);
  const [missionFilter, setMissionFilter] = useState<MissionFilter>('all');

  const assistantScopedCards = useMemo(() => {
    if (!selectedAssistant) return missionCards;
    return missionCards.filter((item) =>
      matchesAssistantId(item.mission.leadAssistantId, selectedAssistant),
    );
  }, [missionCards, selectedAssistant]);

  const runningCount = useMemo(
    () => assistantScopedCards.filter((m) => m.effectiveStatus === 'running').length,
    [assistantScopedCards],
  );

  const clearableMissionIds = useMemo(
    () =>
      assistantScopedCards
        .filter(
          (m) =>
            m.effectiveStatus === 'failed'
            || m.effectiveStatus === 'cancelled'
            || m.effectiveStatus === 'interrupted',
        )
        .map((m) => m.mission.id),
    [assistantScopedCards],
  );

  const filteredMissions = useMemo(() => {
    return assistantScopedCards.filter((item) => {
      if (missionFilter === 'running') {
        return item.effectiveStatus === 'running' || item.effectiveStatus === 'planned';
      }
      if (missionFilter === 'approval') return item.effectiveStatus === 'needs_approval';
      if (missionFilter === 'done') return item.effectiveStatus === 'completed';
      if (missionFilter === 'failed') {
        return (
          item.effectiveStatus === 'failed'
          || item.effectiveStatus === 'cancelled'
          || item.effectiveStatus === 'interrupted'
        );
      }
      return true;
    });
  }, [assistantScopedCards, missionFilter]);

  const visibleWorkflowStrips = useMemo(() => {
    if (!selectedAssistant) return workflowStrips;
    return workflowStrips.filter((strip) =>
      strip.steps.some((step) => matchesAssistantId(step.mission.leadAssistantId, selectedAssistant)),
    );
  }, [selectedAssistant, workflowStrips]);

  return (
    <section className="sa2-section" data-testid="sa-missions-section">
      <div className="sa2-section-head">
        <span className="sa2-section-title">
          任务流{' '}
          <span className={`sa2-badge ${runningCount > 0 ? 'sa2-badge--accent' : ''}`}>
            {assistantScopedCards.length}
          </span>
          {selectedAssistant && (
            <span className="sa2-section-subfilter" data-testid="sa-missions-assistant-scope">
              · {selectedAssistant.displayLabel}
            </span>
          )}
        </span>
        <div className="sa2-filter-row">
          {([
            ['all', '全部'],
            ['running', '进行中'],
            ['approval', '待拍板'],
            ['done', '已完成'],
            ['failed', '失败/中断'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              data-testid={`sa-mission-filter-${key}`}
              className={`sa2-filter-chip ${missionFilter === key ? 'is-active' : ''}`}
              onClick={() => setMissionFilter(key)}
            >
              {label}
            </button>
          ))}
          {clearableMissionIds.length > 0 && onClearFailedMissions && (
            <button
              type="button"
              className="sa2-filter-chip sa2-filter-chip--action"
              data-testid="sa-clear-failed-btn"
              onClick={() => onClearFailedMissions(clearableMissionIds)}
              title="隐藏全部已失败、已取消或已中断的历史记录"
            >
              <Trash2 size={11} />
              <span>清理失败/中断</span>
            </button>
          )}
          {onViewModeChange && (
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
          )}
        </div>
      </div>

      {visibleWorkflowStrips.length > 0 && (
        <div className="sa2-workflow-list" data-testid="sa-workflow-strips">
          {visibleWorkflowStrips.map((strip) => (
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
                        : step.effectiveStatus === 'interrupted'
                          ? '!'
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
              : selectedAssistant
                ? `${selectedAssistant.displayLabel} 在当前筛选条件下暂无任务。`
                : '当前筛选条件下暂无任务。'}
          </div>
        ) : (
          filteredMissions.map(({ mission, delegation, effectiveStatus, owner, summary, latestWorker }) => {
            const isRunning = effectiveStatus === 'running';
            const isQueuedRelay = effectiveStatus === 'planned';
            const isInterrupted = effectiveStatus === 'interrupted';
            const isRetryable = effectiveStatus === 'failed' || effectiveStatus === 'cancelled';
            const canHide = isRetryable || isInterrupted;
            const canResumeInterruptedWorker = Boolean(
              isInterrupted && !delegation && latestWorker?.status === 'interrupted' && onResumeWorker,
            );
            const upstreamMissions = (mission.dependsOnMissionIds ?? [])
              .map((id) => missionById.get(id))
              .filter((m): m is MissionRecord => Boolean(m));
            const downstreamCount = downstreamCountByMission.get(mission.id) ?? 0;
            const missionArtifactCount = artifactCountByMission?.get(mission.id) ?? 0;

            return (
              <article
                key={mission.id}
                className={`sa2-card ${
                  isRunning
                    ? 'sa2-card--running'
                    : isInterrupted
                      ? 'sa2-card--interrupted'
                      : isRetryable
                        ? 'sa2-card--failed'
                        : ''
                }`}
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
                    <span>· {formatRelativeTime(delegation?.updatedAt || mission.updatedAt)}</span>
                    {downstreamCount > 0 && (
                      <span className="sa2-chain-suffix">· 后续 {downstreamCount} 项接力</span>
                    )}
                  </div>
                  <span className={statusPillClass(effectiveStatus)}>
                    {isQueuedRelay ? '待接力' : localizeMissionStatus(effectiveStatus, t)}
                  </span>
                </div>

                <h4 className="sa2-card-title">{mission.title}</h4>
                {(delegation?.progress || delegation?.activeJobs?.length) && (
                  <DelegationProgressLine
                    progress={delegation.progress}
                    activeJobs={delegation.activeJobs}
                    delegationId={delegation.delegationId}
                  />
                )}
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
                {(mission.scopeAudit || mission.lastVerifyEvidence || mission.workflowRound !== undefined || mission.lastSendBackReason) && (
                  <div className="sa2-card-wave1" data-testid={`sa-mission-wave1-${mission.id}`}>
                    {mission.scopeAudit && (
                      <span className={mission.scopeAudit.passed ? 'sa2-wave1-ok' : 'sa2-wave1-danger'}>
                        {mission.scopeAudit.passed
                          ? t('superAgent.wave1.scopePassed')
                          : t('superAgent.wave1.violations', { count: mission.scopeAudit.violations.length })}
                      </span>
                    )}
                    {mission.lastVerifyEvidence && (
                      <span className={mission.lastVerifyEvidence.passed ? 'sa2-wave1-ok' : 'sa2-wave1-danger'}>
                        {mission.lastVerifyEvidence.passed ? t('superAgent.wave1.gatePassed') : t('superAgent.wave1.gateFailed')}
                      </span>
                    )}
                    {mission.workflowRound !== undefined && (
                      <span>{mission.maxRounds
                        ? t('superAgent.wave1.rounds', { current: mission.workflowRound, limit: mission.maxRounds })
                        : t('superAgent.wave1.round', { current: mission.workflowRound })}</span>
                    )}
                    {mission.lastSendBackReason && <span>{t('superAgent.wave1.lastReason', { reason: mission.lastSendBackReason })}</span>}
                  </div>
                )}

                <div className="sa2-card-foot">
                  <span className="sa2-card-foot-left">
                    {owner?.engineLabel
                      ?? (delegation?.engine ? shortEngineBadge(delegation.engine) : '')
                      ?? (latestWorker ? shortEngineBadge(latestWorker.engine) : '')}
                    {delegation?.reusedSession ? t('superAgent.mc.reusedSessionBadge') : ''}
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
                    {isInterrupted && onCancelMission && (
                      <button
                        type="button"
                        className="sa2-ghost-btn sa2-ghost-btn--danger"
                        data-testid={`sa-mission-cancel-${mission.id}`}
                        disabled={busyAction === `cancel:${mission.id}`}
                        onClick={() => onCancelMission(mission.id)}
                        title="关闭并归档此中断任务"
                      >
                        <Archive size={11} />
                        关闭归档
                      </button>
                    )}
                    {(isRetryable || isInterrupted) && (canResumeInterruptedWorker || onRetryMission) && (
                      <button
                        type="button"
                        className="sa2-ghost-btn sa2-ghost-btn--accent"
                        data-testid={`sa-mission-retry-${mission.id}`}
                        disabled={
                          canResumeInterruptedWorker
                            ? busyAction === `resume:${latestWorker!.id}`
                            : busyAction === 'dispatch'
                        }
                        onClick={() => {
                          if (canResumeInterruptedWorker) {
                            onResumeWorker!(latestWorker!.id);
                          } else {
                            onRetryMission?.(mission);
                          }
                        }}
                        title={canResumeInterruptedWorker ? '恢复中断的后台子任务' : '使用同一目标重新派发'}
                      >
                        <RotateCcw size={11} />
                        重试
                      </button>
                    )}
                    {onRedoMission && ['running', 'failed', 'completed', 'interrupted'].includes(effectiveStatus) && (
                      <button
                        type="button"
                        className="sa2-ghost-btn"
                        data-testid={`sa-mission-redo-${mission.id}`}
                        disabled={busyAction === `redo:${mission.id}`}
                        onClick={() => setReasonAction({ kind: 'redo', missionId: mission.id })}
                      >
                        {t('superAgent.wave1.redo')}
                      </button>
                    )}
                    {onSendBackMission && (mission.onRejectMissionId || mission.reviewOfMissionId) && (
                      <button
                        type="button"
                        className="sa2-ghost-btn sa2-ghost-btn--accent"
                        data-testid={`sa-mission-send-back-${mission.id}`}
                        disabled={busyAction === `send-back:${mission.id}`}
                        onClick={() => setReasonAction({ kind: 'send-back', missionId: mission.id })}
                      >
                        {t('superAgent.wave1.sendBack')}
                      </button>
                    )}
                    {canHide && onHideMission && (
                      <button
                        type="button"
                        className="sa2-icon-btn"
                        data-testid={`sa-mission-hide-${mission.id}`}
                        onClick={() => onHideMission(mission.id)}
                        title={isInterrupted ? '从列表隐藏此中断记录' : '从列表隐藏此失败记录'}
                        aria-label={isInterrupted ? '从列表隐藏此中断记录' : '从列表隐藏此失败记录'}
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
      {reasonAction && (
        <MissionReasonDialog
          action={reasonAction} busyAction={busyAction} onClose={() => setReasonAction(null)}
          onRedoMission={onRedoMission} onSendBackMission={onSendBackMission}
        />
      )}
    </section>
  );
};

export default SuperAgentMissionsSection;
