import { MessageSquare } from 'lucide-react';
import { useEffect } from 'react';
import {
  chatStreamCoordinator,
  loadAvailableModels,
  loadSessionHistory,
  loadTurnCheckpoints,
} from '@/domains/chat-engine';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { EmptyState, ErrorCard, cn } from '@/ui';
import { ChatInput } from './ChatInput';
import { PermissionApprovalBar } from './PermissionApprovalBar';
import { RewindConfirmDialog } from './RewindConfirmDialog';
import type { ChatSceneProps } from './types';
import { VirtualMessageList } from './VirtualMessageList';

export function ChatScene({
  sessionId,
  workspaceId,
  workspacePath,
  onOpenPreview,
  className,
}: ChatSceneProps) {
  const sessionError = useChatStreamStore(state =>
    sessionId ? (state.errorBySession[sessionId] ?? null) : null,
  );

  // Attach daemon streaming coordinator and fetch available model list once on mount.
  useEffect(() => {
    const stopCoordinator = chatStreamCoordinator.start();
    const controller = new AbortController();
    void loadAvailableModels(controller.signal).catch(() => {});
    return () => {
      controller.abort();
      stopCoordinator();
    };
  }, []);

  // Hydrate session view & checkpoints when sessionId switches (with AbortSignal race guard).
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    void loadSessionHistory(sessionId, controller.signal, undefined, workspacePath);
    void loadTurnCheckpoints(sessionId, controller.signal).catch(() => {});
    return () => {
      controller.abort();
    };
  }, [sessionId, workspacePath]);

  if (!sessionId) {
    return (
      <div
        data-scene="chat"
        data-chat-empty="true"
        className={cn('flex h-full w-full items-center justify-center bg-canvas p-6', className)}
      >
        <EmptyState
          icon={<MessageSquare className="h-6 w-6" />}
          title="请选择或新建一个对话"
          description="从左侧边栏选择任意会话，或新建对话以开始与 Flint 协作。"
          className="max-w-md"
        />
      </div>
    );
  }

  return (
    <div
      data-scene="chat"
      className={cn('flex h-full min-h-0 w-full flex-col bg-canvas text-text', className)}
    >
      {sessionError ? (
        <div className="shrink-0 px-5 pt-3">
          <ErrorCard
            title="会话加载或执行异常"
            detail={sessionError}
            className="mx-auto max-w-3xl"
          />
        </div>
      ) : null}

      <VirtualMessageList
        sessionId={sessionId}
        workspaceId={workspaceId}
        onOpenPreview={onOpenPreview}
      />

      <PermissionApprovalBar sessionId={sessionId} />

      <ChatInput
        sessionId={sessionId}
        workspaceId={workspaceId}
        workspacePath={workspacePath}
      />

      <RewindConfirmDialog />
    </div>
  );
}

export default ChatScene;
