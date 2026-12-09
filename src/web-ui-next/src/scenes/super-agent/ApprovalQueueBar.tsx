import { useState } from 'react';
import { Check, FileDiff, GitBranch, ShieldCheck, X } from 'lucide-react';
import type { UnifiedApprovalView } from '@/domains/stores/orchestrationStore';
import { Button, Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, Input } from '@/ui';

export interface ApprovalQueueBarProps {
  approvals: readonly UnifiedApprovalView[];
  onResolve: (approvalId: string, decision: 'approve' | 'reject', note?: string) => Promise<void>;
}

export function ApprovalQueueBar({ approvals, onResolve }: ApprovalQueueBarProps) {
  const pending = approvals.filter(a => a.status === 'pending' || a.status === 'needs_review');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const selected = pending.find(a => a.approvalId === selectedId) ?? null;

  if (pending.length === 0) {
    return null;
  }

  const handleDecision = async (approvalId: string, decision: 'approve' | 'reject', reason?: string) => {
    setBusyId(approvalId);
    try {
      await onResolve(approvalId, decision, reason);
      if (selectedId === approvalId) {
        setSelectedId(null);
        setNote('');
      }
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      data-testid="unified-approval-bar"
      className="rounded-xl border border-warning/35 bg-warning/10 px-4 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-text">
          <ShieldCheck className="h-4 w-4 text-warning" />
          <span>统一待审批队列 ({pending.length})</span>
        </div>
        <span className="text-[11px] text-text-muted">点击条目查看差异详情或附带审批意见</span>
      </div>

      <div className="mt-2.5 flex flex-col gap-2">
        {pending.map(item => {
          const isBusy = busyId === item.approvalId;
          return (
            <div
              key={item.approvalId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2"
            >
              <button
                type="button"
                onClick={() => {
                  setSelectedId(item.approvalId);
                  setNote('');
                }}
                className="min-w-0 flex-1 text-left cursor-pointer"
              >
                <div className="flex items-center gap-2">
                  <span className="truncate text-xs font-medium text-text">{item.title}</span>
                  {item.diffStats ? (
                    <span className="inline-flex items-center gap-1 rounded bg-canvas px-1.5 py-0.5 text-[10px] font-mono text-text-muted">
                      <FileDiff className="h-3 w-3" />
                      {item.diffStats}
                    </span>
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
                  variant="danger"
                  disabled={isBusy}
                  onClick={() => void handleDecision(item.approvalId, 'reject')}
                >
                  <X className="h-3.5 w-3.5" />
                  驳回
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      <Dialog
        open={Boolean(selected)}
        onOpenChange={open => {
          if (!open) {
            setSelectedId(null);
            setNote('');
          }
        }}
      >
        <DialogContent className="p-5 space-y-4">
          {selected ? (
            <>
              <div className="space-y-1">
                <DialogTitle>{selected.title}</DialogTitle>
                <DialogDescription>
                  审批项 {selected.approvalId} · 类型 {selected.kind}
                  {selected.leadAssistantId ? ` · 责任助理 ${selected.leadAssistantId}` : ''}
                </DialogDescription>
              </div>

              <div className="space-y-2 rounded-xl border border-border bg-surface p-3 text-xs">
                <p className="whitespace-pre-wrap text-text">
                  {selected.summary || '暂无摘要说明'}
                </p>
                <div className="flex flex-wrap gap-3 pt-1 text-[11px] text-text-muted">
                  {selected.missionId ? <span>Mission: {selected.missionId}</span> : null}
                  {selected.workerId ? <span>Worker: {selected.workerId}</span> : null}
                  {selected.branch ? <span>Branch: {selected.branch}</span> : null}
                  {selected.diffStats ? <span className="font-mono">Diff: {selected.diffStats}</span> : null}
                </div>
              </div>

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

              <div className="flex items-center justify-end gap-2 pt-1">
                <DialogClose render={<Button size="sm" variant="ghost">取消</Button>} />
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busyId === selected.approvalId}
                  onClick={() => void handleDecision(selected.approvalId, 'reject', note)}
                >
                  <X className="h-3.5 w-3.5" />
                  附理由驳回
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busyId === selected.approvalId}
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
    </section>
  );
}
