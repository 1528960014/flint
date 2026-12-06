import React, { useMemo } from 'react';
import { Check, Eye } from 'lucide-react';
import { Button } from '@openbitfun/ui';
import type { ApprovalItem } from '@/core/super-agent';
import { canApproveItem } from './SuperAgentApprovalsSection';

export interface SuperAgentApprovalDockProps {
  pendingApprovals: ApprovalItem[];
  busyAction: string | null;
  onOpenPreviewForMission?: (missionId: string, approvalId?: string) => void;
  onApproveSingle: (item: ApprovalItem, decision: 'approve' | 'reject') => void;
  onViewAllApprovals: () => void;
}

const SuperAgentApprovalDock: React.FC<SuperAgentApprovalDockProps> = ({
  pendingApprovals,
  busyAction,
  onOpenPreviewForMission,
  onApproveSingle,
  onViewAllApprovals,
}) => {
  const firstItem = useMemo(
    () => pendingApprovals.find(canApproveItem) ?? pendingApprovals[0] ?? null,
    [pendingApprovals],
  );

  if (pendingApprovals.length === 0 || !firstItem) {
    return null;
  }

  const actionable = canApproveItem(firstItem);

  return (
    <div
      className="sa2-approval-dock"
      data-testid="sa-approval-dock"
      role="region"
      aria-label="待拍板提醒条"
    >
      <div className="sa2-approval-dock__info">
        <span className="sa2-dot sa2-dot--warn" aria-hidden="true" />
        <span className="sa2-approval-dock__count">{pendingApprovals.length} 项待拍板</span>
        <span className="sa2-approval-dock__sep" aria-hidden="true">·</span>
        <span className="sa2-approval-dock__title" title={firstItem.title}>
          {firstItem.title}
        </span>
      </div>

      <div className="sa2-approval-dock__actions">
        {firstItem.missionId && onOpenPreviewForMission && (
          <button
            type="button"
            className="sa2-ghost-btn"
            data-testid="sa-approval-dock-preview"
            onClick={() => onOpenPreviewForMission(firstItem.missionId, firstItem.id)}
          >
            <Eye size={11} />
            看预览
          </button>
        )}

        {actionable && (
          <Button
            type="button"
            variant="primary"
            size="xs"
            data-testid="sa-approval-dock-approve"
            disabled={busyAction === 'resolveApprovals'}
            onClick={() => onApproveSingle(firstItem, 'approve')}
          >
            <Check size={11} />
            {firstItem.kind === 'merge_worktree' ? '合并' : '同意'}
          </Button>
        )}

        {pendingApprovals.length > 1 && (
          <button
            type="button"
            className="sa2-ghost-btn"
            data-testid="sa-approval-dock-all"
            onClick={onViewAllApprovals}
          >
            查看全部
          </button>
        )}
      </div>
    </div>
  );
};

export default SuperAgentApprovalDock;
