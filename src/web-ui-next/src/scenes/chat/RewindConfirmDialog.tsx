import { useState } from 'react';
import type { ScopedRewindRequest } from '@/daemon-sdk/types/chat';
import { executeScopedRewind } from '@/domains/chat-engine';
import { useChatInteractionStore, type RewindConfirmationTarget } from '@/domains/stores/chatInteractionStore';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { AlertDialogCancel, AlertDialogAction, NativeSelect, Button, AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from '@/ui';

export function RewindConfirmDialog({ sessionId, workspacePath }: { sessionId: string; workspacePath?: string | null }) {
  const target = useChatInteractionStore(s => s.rewindTarget);
  const [notice, setNotice] = useState('');
  return <>
    {notice && <p role="status" className="px-4 text-xs">{notice}</p>}
    {target && target.sessionId === sessionId && target.workspacePath === workspacePath &&
      <Confirmation key={target.checkpointId} target={target} onCompleted={setNotice} />}
  </>;
}

function Confirmation({ target, onCompleted }: { target: RewindConfirmationTarget; onCompleted: (notice: string) => void }) {
  const busy = useChatInteractionStore(s => s.rewinding);
  const hasDraft = useChatInteractionStore(s => {
    const d: import('@/domains/chat-engine/composerDraft').ComposerDraft | undefined = s.draftsBySession[target.sessionId];
    return !!(d?.text || d?.snapshots?.length || d?.attachmentPaths.length);
  });
  const close = useChatInteractionStore(s => s.closeRewindDialog);
  const [mode, setMode] = useState<ScopedRewindRequest['rewindMode']>(target.canRewindConversation ? 'conversation_only' : 'code_and_conversation');
  const [error, setError] = useState('');
  const [recovery, setRecovery] = useState(false);
  const eligible = useChatStreamStore(s => {
    const slice = s.sessionsById[target.sessionId];
    const cp = slice?.checkpoints.find(cp => cp.sessionId === target.sessionId && cp.turnId === target.turnId &&
      cp.checkpointId === target.checkpointId && cp.turnIndex === target.targetTurnIndex && cp.boundary === 'before_turn');
    return slice?.phase === 'idle' && !!cp && (mode === 'conversation_only' ? !!slice.conversationOnlyRewind :
      !!cp.checkpointCommit && cp.quality !== 'unavailable');
  });
  const confirm = async () => {
    if (!eligible || busy || recovery || useChatInteractionStore.getState().rewinding) return;
    setError('');
    const { sessionId, workspacePath, workspaceId, targetTurnIndex, turnId } = target;
    try {
      const result = await executeScopedRewind({ sessionId, workspacePath, workspaceId, targetTurnId: turnId, targetTurnIndex, rewindMode: mode });
      if (result.status === 'recovery_required') {
        setRecovery(true);
        setError(`需要恢复（${result.mutationId}）：${result.reason}。受影响文件：${result.affectedFiles.join('、') || '无'}`);
      } else {
        onCompleted(`已回退 ${result.retiredTurnIds.length} 个回合。已恢复文件：${result.restoredFiles.join('、') || '无'}${result.undoSnapshotId ? '；撤销快照：' + result.undoSnapshotId : ''}`);
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  return <AlertDialog open onOpenChange={open => { if (!open && !busy) close(); }} busy={busy}>
    <AlertDialogContent className="max-w-md space-y-4 p-5">
      <AlertDialogTitle>回退到此回合之前？</AlertDialogTitle>
      <AlertDialogDescription>将移除所选回合及之后的对话。{target.turnPreview}{hasDraft && ' 当前未发送的草稿可能被回退回执替换。'}</AlertDialogDescription>
      <label>回退范围 <NativeSelect value={mode} disabled={busy || recovery}
        onChange={e => setMode(e.target.value === 'conversation_only' ? 'conversation_only' : 'code_and_conversation')}>
        {target.canRewindConversation && <option value="conversation_only">仅对话</option>}
        {target.canRestoreFiles && <option value="code_and_conversation">对话和工作区文件</option>}
      </NativeSelect></label>
      {!eligible && !busy && !recovery && <p role="status">检查点或会话状态已改变，请关闭后重新选择。</p>}
      {error && <p role="alert">{error}</p>}
      <div className="flex justify-end gap-2">
        <AlertDialogCancel render={<Button variant="ghost" />}>{recovery ? '关闭' : '取消'}</AlertDialogCancel>
        <AlertDialogAction closeOnSuccess={false} variant="danger" disabled={busy || recovery || !eligible} onConfirm={confirm}>{busy ? '正在回退…' : '确认回退'}</AlertDialogAction>
      </div>
    </AlertDialogContent>
  </AlertDialog>;
}
