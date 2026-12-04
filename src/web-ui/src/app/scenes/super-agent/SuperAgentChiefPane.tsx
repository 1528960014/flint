import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { X } from 'lucide-react';
import ChatPane from '@/app/scenes/session/ChatPane';
import type { ChatInputRegistration, ChatInputSubmission } from '@/flow_chat/components/chatInputRegistration';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { getActiveSurfaceId, isSurfaceChangedError } from '@/infrastructure/peer-device/deviceSurface';
import { notificationService } from '@/shared/notification-system';
import type { SuperAgentOverview } from '@/core/super-agent';
import {
  buildChiefFirstTurnPrompt,
  isActiveDelegationStatus,
  isActiveWorkerStatus,
  type AssistantViewItem,
  type QuoteDraft,
} from './superAgentViewModel';

const CHIEF_DRAFT_SENTINEL_SESSION_ID = '__super_agent_chief_draft__';

export interface SuperAgentChiefPaneProps {
  chiefDisplayName: string;
  chiefSessionId: string | null;
  onSessionIdChange: (sessionId: string) => void;
  hostWorkspace: { id: string; rootPath: string } | null;
  overview: SuperAgentOverview | null;
  assistants: AssistantViewItem[];
  quoteDraft: QuoteDraft | null;
  onClearQuote: () => void;
  isActive: boolean;
  isDraggingSplit: boolean;
}

const SuperAgentChiefPane: React.FC<SuperAgentChiefPaneProps> = ({
  chiefDisplayName,
  chiefSessionId,
  onSessionIdChange,
  hostWorkspace,
  overview,
  assistants,
  quoteDraft,
  onClearQuote,
  isActive,
  isDraggingSplit,
}) => {
  const surfaceId = getActiveSurfaceId();
  const sendingRef = useRef(false);

  // Hydrate persisted Chief session if it exists as historical metadata-only or not yet loaded
  useEffect(() => {
    if (!chiefSessionId || !isActive) return;
    let cancelled = false;
    const ensureLoaded = async () => {
      try {
        let session = flowChatStore.getState().sessions.get(chiefSessionId);
        if ((!session || session.externalPlaceholder) && hostWorkspace?.id) {
          const ok = await flowChatStore.ensurePersistedSessionMetadata(chiefSessionId, hostWorkspace.id);
          if (cancelled || !ok) return;
          session = flowChatStore.getState().sessions.get(chiefSessionId);
        }
        if (
          !cancelled
          && session?.isHistorical
          && (session.historyState === 'metadata-only' || session.historyState === 'failed')
        ) {
          await flowChatManager.hydrateSessionHistoryForDetail(chiefSessionId);
        }
      } catch {
        // Keep clean draft fallback if historical session no longer exists
      }
    };
    void ensureLoaded();
    return () => {
      cancelled = true;
    };
  }, [chiefSessionId, hostWorkspace?.id, isActive]);

  const sendChiefMessage = useCallback(async (rawText: string, displayOverride?: string) => {
    const trimmed = rawText.trim();
    if (!trimmed || sendingRef.current) return;
    if (!hostWorkspace) {
      notificationService.error('未找到可用的本地助理工作区，请先创建或启用一个助理后再对话。');
      return;
    }

    const activeQuote = quoteDraft;
    const baseDisplay = (displayOverride ?? trimmed).trim();
    const displayText = activeQuote ? `[引用: ${activeQuote.label}]\n${baseDisplay}` : baseDisplay;
    const modelText = activeQuote ? `[引用上下文: ${activeQuote.text}]\n${trimmed}` : trimmed;

    sendingRef.current = true;
    if (activeQuote) onClearQuote();

    try {
      let sessionId = chiefSessionId;
      const existing = sessionId ? flowChatStore.getState().sessions.get(sessionId) : undefined;
      if (!sessionId || !existing) {
        sessionId = await flowChatManager.createChatSession({
          workspaceId: hostWorkspace.id,
          workspacePath: hostWorkspace.rootPath,
        });
        onSessionIdChange(sessionId);
      }

      const currentSession = flowChatStore.getState().sessions.get(sessionId);
      const isFirstTurn = (currentSession?.dialogTurns.length ?? 0) === 0;
      const promptToSend = isFirstTurn
        ? buildChiefFirstTurnPrompt({
            chiefDisplayName,
            overview,
            assistants,
            userText: modelText,
          })
        : modelText;

      await flowChatManager.sendMessage(promptToSend, sessionId, displayText);
    } catch (error) {
      if (!isSurfaceChangedError(error)) {
        notificationService.error(
          error instanceof Error ? error.message : '发送消息失败，请稍后重试。',
        );
      }
    } finally {
      sendingRef.current = false;
    }
  }, [
    assistants,
    chiefDisplayName,
    chiefSessionId,
    hostWorkspace,
    onClearQuote,
    onSessionIdChange,
    overview,
    quoteDraft,
  ]);

  const handleComposerSubmit = useCallback(async (submission: ChatInputSubmission) => {
    await sendChiefMessage(submission.text, submission.displayText);
  }, [sendChiefMessage]);

  const chatInputRegistration = useMemo<ChatInputRegistration>(() => ({
    registrationId: 'super-agent-chief',
    placeholder: `直接给 ${chiefDisplayName} 下指令，例如：让某位助理整理资料，或做一次全局巡检…`,
    workspacePath: hostWorkspace?.rootPath ?? '',
    onSubmit: handleComposerSubmit,
  }), [chiefDisplayName, handleComposerSubmit, hostWorkspace?.rootPath]);

  const sessionRef = useMemo(
    () => ({
      sessionId: chiefSessionId || CHIEF_DRAFT_SENTINEL_SESSION_ID,
      surfaceId,
    }),
    [chiefSessionId, surfaceId],
  );

  const runningCount = useMemo(() => {
    if (!overview) return 0;
    const workers = overview.workers.filter((w) => isActiveWorkerStatus(w.status)).length;
    const delegations = (overview.delegations ?? []).filter((d) => isActiveDelegationStatus(d.status)).length;
    return workers + delegations;
  }, [overview]);

  const pendingApprovals = overview?.pendingApprovals.filter((a) => a.status === 'pending').length ?? 0;

  const quickPrompts = useMemo(() => {
    const firstAssistant = assistants[0]?.name ?? '助理';
    const secondAssistant = assistants[1]?.name;
    const parallelPrompt = secondAssistant
      ? `请帮我拆解一下当前重点任务，按专长分别派给${firstAssistant}和${secondAssistant}同步推进，完成后汇总给我确认。`
      : `请帮我梳理当前待办，并安排${firstAssistant}优先推进最重要的一项。`;

    return [
      {
        title: '全局态势简报',
        desc: '汇总各助理近期进展、待拍板与风险提醒',
        prompt: '给我一份当前所有助理的全局进度简报，重点标出待我拍板和近期要注意的风险。',
      },
      {
        title: '一键全局巡检',
        desc: '排查停滞任务、写冲突与异常提醒',
        prompt: '请立刻执行一次全局巡检（super_agent_patrol），检查有没有停滞任务、跨助理冲突或临期提醒。',
      },
      {
        title: '跨助理并行派活',
        desc: '直接用自然语言拆解并分派给团队',
        prompt: parallelPrompt,
      },
    ];
  }, [assistants]);

  const emptyState = useMemo(
    () => (
      <div className="sa2-empty-state" data-testid="sa-chief-empty-state">
        <div className="sa2-empty-badge">
          <span className={`sa2-dot ${runningCount > 0 ? 'sa2-dot--running' : 'sa2-dot--ok'}`} />
          <span>
            {runningCount} 项进行中 · {pendingApprovals} 项待拍板 · {assistants.length} 位助理在线
          </span>
        </div>
        <h2 className="sa2-empty-title">想让团队先推进哪件事？</h2>
        <p className="sa2-empty-desc">
          直接用自然语言下指令即可。{chiefDisplayName} 会按各位助理的专长拆解派发、盯进度，并在需要你决策时汇总到右侧。
        </p>
        <div className="sa2-prompt-grid">
          {quickPrompts.map((item) => (
            <button
              key={item.title}
              type="button"
              className="sa2-prompt-chip"
              onClick={() => void sendChiefMessage(item.prompt)}
            >
              <strong>{item.title}</strong>
              <span>{item.desc}</span>
            </button>
          ))}
        </div>
      </div>
    ),
    [assistants.length, chiefDisplayName, pendingApprovals, quickPrompts, runningCount, sendChiefMessage],
  );

  return (
    <div className="sa2-chief-pane" data-testid="sa-chief-pane">
      {quoteDraft && (
        <div className="sa2-quote-banner" data-testid="sa-quote-banner">
          <span className="sa2-quote-banner__text">已引用 · {quoteDraft.label}</span>
          <button
            type="button"
            className="sa2-icon-btn"
            onClick={onClearQuote}
            aria-label="取消引用"
            title="取消引用"
          >
            <X size={13} />
          </button>
        </div>
      )}

      <div className="sa2-chat-host">
        <ChatPane
          sessionRef={sessionRef}
          viewId="super-agent-chief"
          presentation="standard"
          width={0}
          isFullscreen={false}
          isSceneActive={isActive}
          isDragging={isDraggingSplit}
          workspacePath={hostWorkspace?.rootPath}
          showChatInput
          resizeSuspended={isDraggingSplit}
          emptyState={emptyState}
          chatInputRegistration={chatInputRegistration}
        />
      </div>
    </div>
  );
};

export default SuperAgentChiefPane;
