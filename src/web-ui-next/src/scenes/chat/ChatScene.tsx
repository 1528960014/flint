import { ChatWelcome } from './ChatWelcome';
import { InspectMessage } from './inspectContext';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { MotionProvider } from '@/ui/motion';
import { ComposerOrigin, type ComposerFlight } from './composerFlight';
import './chat-motion.css';
import {
  chatStreamCoordinator,
  loadAvailableModels,
  loadSessionHistory,
  loadTurnCheckpoints,
} from '@/domains/chat-engine';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { ErrorCard, cn } from '@/ui';
import { ChatInput } from './ChatInput';
import { PermissionApprovalBar } from './PermissionApprovalBar';
import { RewindConfirmDialog } from './RewindConfirmDialog';
import type { ChatSceneProps } from './types';
import { UserQuestionBar } from './UserQuestionBar';
import { VirtualMessageList } from './VirtualMessageList';

const Inspector = lazy(()=>import('./SessionInspector'));

export function ChatScene({
  sessionId,
  workspaceId,
  workspacePath,
  workspaceKind,
  onOpenPreview,
  className,
}: ChatSceneProps) {
  const [inspect,setInspect]=useState<{itemId:string;turnId:string;workspaceId:string;sessionId:string;trigger:HTMLElement}|null>(null);
  const origin = useRef<ComposerFlight | null>(null);
  const inspectMessage = useCallback((itemId: string, turnId: string, trigger: HTMLElement) => {
    if (workspaceId && sessionId) setInspect({ itemId, turnId, trigger, workspaceId, sessionId });
  }, [workspaceId, sessionId]);
  useEffect(()=>setInspect(null),[workspaceId,sessionId]);
  const sessionError = useChatStreamStore(state => {
    if (!sessionId) return null;
    const error = state.errorBySession[sessionId];
    const last = state.sessionsById[sessionId]?.turnIds.at(-1);
    return last && state.itemsById[last + ':error-card']?.text === error ? null : error;
  });
  const [modelError, setModelError] = useState('');
  const [modelRefresh, setModelRefresh] = useState(0);

  // Attach daemon streaming coordinator and fetch available model list once on mount.
  useEffect(() => {
    const stopCoordinator = chatStreamCoordinator.start();
    return stopCoordinator;
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setModelError('');
    void loadAvailableModels(controller.signal).catch(e => { if (!controller.signal.aborted) setModelError(String(e)); });
    return () => controller.abort();
  }, [modelRefresh]);

  // Hydrate session view & checkpoints when sessionId switches (with AbortSignal race guard).
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    void loadSessionHistory(sessionId, controller.signal, undefined, { workspacePath: workspacePath ?? undefined, workspaceId: workspaceId ?? undefined });

    return () => {
      controller.abort();
    };
  }, [sessionId, workspacePath, workspaceId]);

  useEffect(() => {
    if (!sessionId) return;
    // Checkpoint IO doesn't own the scene's render lifecycle. A phase change
    // must not rerender the entire transcript, permission bars and composer.
    let active: AbortController | undefined;
    const off = useChatStreamStore.subscribe(s => s.sessionsById[sessionId]?.phase, phase => {
      active?.abort();
      const controller = new AbortController(); active = controller;
      const slice = useChatStreamStore.getState().sessionsById[sessionId];
      if (slice?.checkpoints.length || slice?.conversationOnlyRewind)
        useChatStreamStore.getState().setSessionCheckpoints(sessionId, []);
      if (workspaceKind !== 'remote' && workspacePath && (!phase || phase === 'idle'))
        void loadTurnCheckpoints({ sessionId, workspacePath, workspaceId: workspaceId ?? undefined }, controller.signal)
          .catch(error => {
            if (!controller.signal.aborted) useChatStreamStore.getState().setSessionError(sessionId, String(error));
          });
    }, { fireImmediately: true });
    return () => { off(); active?.abort(); };
  }, [sessionId, workspaceId, workspacePath, workspaceKind]);

  if (!sessionId) {
    return (
      <div
        data-scene="chat"
        data-chat-empty="true"
        className={cn('flex h-full w-full items-center justify-center bg-canvas p-6', className)}
      >
        <ChatWelcome />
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

      <MotionProvider features="max"><ComposerOrigin.Provider value={origin}>
      <InspectMessage.Provider value={workspaceId && workspaceKind!=='remote' ? inspectMessage : null}>
      <VirtualMessageList key={JSON.stringify([workspaceId, workspacePath, sessionId])}
        workspacePath={workspaceKind === 'remote' ? null : workspacePath}
        sessionId={sessionId}
        workspaceId={workspaceId}
        onOpenPreview={onOpenPreview}
      />

      </InspectMessage.Provider>
      {inspect && inspect.sessionId===sessionId && inspect.workspaceId===workspaceId && <Suspense fallback={<p role="status">正在打开回合详情…</p>}>
        <Inspector {...inspect} onClose={()=>setInspect(null)}/></Suspense>}
      <PermissionApprovalBar sessionId={sessionId} />
      <UserQuestionBar sessionId={sessionId} />

      {workspaceKind === 'remote' && <p role="status" className="px-5 text-xs text-text-muted">当前对话仅供查看。本机运行时不能在SSH工作区执行对话。</p>}
      {modelError && <div className="px-5 text-xs text-warning" role="status">模型目录读取失败：{modelError}{' '}
        <button type="button" className="underline" onClick={() => setModelRefresh(n => n + 1)}>重试</button></div>}
      <ChatInput
        disabled={workspaceKind === 'remote'}
        sessionId={sessionId}
        workspaceId={workspaceId}
        workspacePath={workspacePath}
      />

      </ComposerOrigin.Provider></MotionProvider>
      {workspaceKind !== 'remote' && <RewindConfirmDialog key={sessionId} sessionId={sessionId} workspacePath={workspacePath} />}
    </div>
  );
}

export default ChatScene;
