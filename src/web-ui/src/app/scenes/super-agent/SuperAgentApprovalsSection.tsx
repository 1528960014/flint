import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@openbitfun/ui';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import { localizeApprovalKind, type ApprovalItem } from '@/core/super-agent';
import {
  formatRelativeTime,
  type AssistantViewItem,
  type LiveTarget,
} from './superAgentViewModel';

export function canApproveItem(item: ApprovalItem): boolean {
  return item.status === 'pending' && (item.kind === 'merge_worktree' || item.kind === 'accept_readonly');
}

export function canDiscardItem(item: ApprovalItem): boolean {
  return canApproveItem(item) || (item.status === 'pending' && item.kind === 'escalation');
}

export interface SuperAgentApprovalsSectionProps {
  pendingApprovals: ApprovalItem[];
  findAssistant: (candidateId: string) => AssistantViewItem | undefined;
  busyAction: string | null;
  onOpenLiveTarget: (target: LiveTarget) => void;
  onOpenPreviewForMission?: (missionId: string, approvalId?: string) => void;
  onQuoteToChief: (label: string, text?: string) => void;
  onApproveSingle: (item: ApprovalItem, decision: 'approve' | 'reject') => void;
  onApproveAll: (items: ApprovalItem[]) => void;
}

const SuperAgentApprovalsSection: React.FC<SuperAgentApprovalsSectionProps> = ({
  pendingApprovals,
  findAssistant,
  busyAction,
  onOpenLiveTarget,
  onOpenPreviewForMission,
  onQuoteToChief,
  onApproveSingle,
  onApproveAll,
}) => {
  const { t } = useTranslation('scenes/profile');
  const [expandedApprovalIds, setExpandedApprovalIds] = useState<Record<string, boolean>>({});

  const approvableBatch = useMemo(() => {
    const approvable = pendingApprovals.filter(canApproveItem);
    if (approvable.length <= 1) return [];
    const homogeneous = approvable.every((item) => item.kind === approvable[0].kind);
    return homogeneous ? approvable : [];
  }, [pendingApprovals]);

  if (pendingApprovals.length === 0) {
    return null;
  }

  const toggleApprovalDetails = (id: string) => {
    setExpandedApprovalIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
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
                  {item.status === 'pending' && canDiscardItem(item) && (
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
                  {item.status === 'pending' && canApproveItem(item) && (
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
  );
};

export default SuperAgentApprovalsSection;
