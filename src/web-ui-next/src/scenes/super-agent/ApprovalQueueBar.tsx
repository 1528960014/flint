import { useSceneAction } from './useSceneRequest';
import { useState } from 'react';
import { Check, FileDiff, GitBranch, ShieldCheck, X } from 'lucide-react';
import type { UnifiedApprovalView } from '@/domains/stores/orchestrationStore';
import { Card, Badge, Button, Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, Input } from '@/ui';

export interface ApprovalQueueBarProps {
  approvals: readonly UnifiedApprovalView[];
  onResolve: (approvalId: string, decision: 'approve' | 'reject', note?: string) => Promise<void>;
}

export function ApprovalQueueBar({ approvals, onResolve }: ApprovalQueueBarProps) {
  const pending = approvals.filter(a => a.status === 'pending' || a.status === 'needs_review');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const action = useSceneAction();

  const selected = pending.find(a => a.approvalId === selectedId) ?? null;

  if (pending.length === 0) {
    return null;
  }

  const handleDecision = async (approvalId: string, decision: 'approve' | 'reject', reason?: string) => {
    await action.run(async () => {
      await onResolve(approvalId, decision, reason);
      if (selectedId === approvalId) {
        setSelectedId(null);
        setNote('');
      }
    });
  };

  return (
    <Card render={<section />} variant="outlined"
      data-testid="unified-approval-bar"
      className="border-warning/35 bg-warning/5 px-4 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-text">
          <ShieldCheck className="h-4 w-4 text-warning" />
          <span>统一待审批队列 ({pending.length})</span>
        </div>
        <span className="text-[11px] text-text-muted">点击条目查看差异详情或附带审批意见</span>
      </div>

      {action.error && !selected && <p role="alert" className="mt-2 rounded border border-danger bg-surface p-2 text-xs text-text">{action.error}</p>}
      <div className="mt-2.5 flex flex-col gap-2">
        {pending.map(item => {
          const isBusy = action.busy;
          return (
            <Card variant="outlined"
              key={item.approvalId}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
            >
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  setSelectedId(item.approvalId);
                  setNote('');
                }}
                className="min-w-0 flex-1 text-left cursor-pointer"
              >
                <div className="flex items-center gap-2">
                  <span className="break-words text-xs font-medium text-text">{item.title}</span>
                  {item.status === 'needs_review' && <Badge tone="warning">需人工复核</Badge>}
                  {item.diffStats ? (
                    <Badge className="font-mono" icon={<FileDiff />}>
                      {item.diffStats}
                    </Badge>
                  ) : null}
                  {item.branch ? (
                    <span className="inline-flex items-center gap-1 text-[10px] text-text-muted">
                      <GitBranch className="h-3 w-3" />
                      {item.branch}
                    </span>
                  ) : null}
                </div>
                {item.summary ? (
                  <p className="mt-0.5 truncate text-[11px] text-text-muted">{item.summary}</p>
                ) : null}
              </button>

              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={isBusy}
                  onClick={() => {
                    setSelectedId(item.approvalId);
                    setNote('');
                  }}
                >
                  详情
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={isBusy}
                  onClick={() => void handleDecision(item.approvalId, 'approve')}
                >
                  <Check className="h-3.5 w-3.5" />
                  批准
                </Button>
                <Button
                  size="sm"
                  variant="danger" className="text-text"
                  disabled={isBusy}
                  onClick={() => void handleDecision(item.approvalId, 'reject')}
                >
                  <X className="h-3.5 w-3.5" />
                  驳回
                </Button>
              </div>
            </Card>
          );
        })}
      </div>

      <Dialog
        open={Boolean(selected)} canClose={() => !action.busy}
        onOpenChange={open => {
          if (!open) {
            setSelectedId(null);
            setNote('');
          }
        }}
      >
        <DialogContent className="space-y-4 overflow-y-auto p-5">
          {selected ? (
            <>
              <div className="space-y-1">
                <DialogTitle>{selected.title}</DialogTitle>
                <DialogDescription>
                  审批项 {selected.approvalId} · 类型 {selected.kind}
                  {selected.leadAssistantId ? ` · 责任助理 ${selected.leadAssistantId}` : ''}
                </DialogDescription>
              </div>

              <Card variant="outlined" className="space-y-2 p-3 text-xs">
                <p className="whitespace-pre-wrap text-text">
                  {selected.summary || '暂无摘要说明'}
                </p>
                <div className="flex flex-wrap gap-3 pt-1 text-[11px] text-text-muted">
                  {selected.missionId ? <span>Mission: {selected.missionId}</span> : null}
                  {selected.workerId ? <span>Worker: {selected.workerId}</span> : null}
                  {selected.branch ? <span>Branch: {selected.branch}</span> : null}
                  {selected.diffStats ? <span className="font-mono">Diff: {selected.diffStats}</span> : null}
                </div>
              </Card>

              <div className="space-y-1.5">
                <label htmlFor="approval-decision-note" className="block text-xs font-medium text-text">
                  审批理由 / 备注（可选）
                </label>
                <Input
                  id="approval-decision-note"
                  value={note}
                  onChange={e => setNote(e.target.value)}
                  placeholder="填写批准说明或驳回修改建议…"
                />
              </div>

              {action.error && <p role="alert" className="text-xs text-text">{action.error}</p>}
              <div className="flex items-center justify-end gap-2 pt-1">
                <DialogClose render={<Button size="sm" variant="ghost">取消</Button>} />
                <Button
                  size="sm"
                  variant="danger" className="text-text"
                  disabled={action.busy}
                  onClick={() => void handleDecision(selected.approvalId, 'reject', note)}
                >
                  <X className="h-3.5 w-3.5" />
                  附理由驳回
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={action.busy}
                  onClick={() => void handleDecision(selected.approvalId, 'approve', note)}
                >
                  <Check className="h-3.5 w-3.5" />
                  确认批准
                </Button>
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
