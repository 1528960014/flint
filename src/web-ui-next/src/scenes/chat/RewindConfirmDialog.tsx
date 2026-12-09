import { RotateCcw } from 'lucide-react';
import { executeScopedRewind } from '@/domains/chat-engine';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/ui';

export function RewindConfirmDialog() {
  const rewindTarget = useChatInteractionStore(state => state.rewindTarget);
  const rewinding = useChatInteractionStore(state => state.rewinding);
  const closeRewindDialog = useChatInteractionStore(state => state.closeRewindDialog);

  const open = rewindTarget !== null;

  const handleConfirm = (): void => {
    if (!rewindTarget || rewinding) return;
    void executeScopedRewind(rewindTarget.sessionId, rewindTarget.turnId);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={nextOpen => {
        if (!nextOpen && !rewinding) {
          closeRewindDialog();
        }
      }}
      canClose={() => !rewinding}
    >
      <DialogContent className="max-w-md p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-warning/15 text-warning">
            <RotateCcw className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1 space-y-1.5">
            <DialogTitle>确认 Scoped Rewind 回滚？</DialogTitle>
            <DialogDescription>
              将把当前会话及工作区检查点回滚到选定回合，该回合之后的对话记录将被截断。
            </DialogDescription>
          </div>
        </div>

        {rewindTarget ? (
          <div className="mt-4 space-y-1.5 rounded-xl border border-border bg-surface p-3 text-xs">
            <div className="flex items-center justify-between text-text-muted">
              <span>目标回合</span>
              <span className="font-mono text-text">{rewindTarget.turnId}</span>
            </div>
            {rewindTarget.filesChanged !== undefined ? (
              <div className="flex items-center justify-between text-text-muted">
                <span>关联变更文件</span>
                <span className="font-mono text-text">{rewindTarget.filesChanged} 个</span>
              </div>
            ) : null}
            {rewindTarget.turnPreview ? (
              <p className="m-0 pt-1 text-text-muted line-clamp-2">
                “{rewindTarget.turnPreview}”
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="mt-5 flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={rewinding} onClick={closeRewindDialog}>
            取消
          </Button>
          <Button variant="danger" size="sm" disabled={rewinding} onClick={handleConfirm}>
            {rewinding ? '正在回滚…' : '确认回滚'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
