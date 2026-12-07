import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Sparkles, X } from 'lucide-react';
import ChatPane from '@/app/scenes/session/ChatPane';
import type { ChatInputRegistration, ChatInputSubmission } from '@/flow_chat/components/chatInputRegistration';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { sessionComposerStore } from '@/flow_chat/store/sessionComposerStore';
import {
  compareSessionsForDisplay,
  sessionBelongsToWorkspaceNavRow,
} from '@/flow_chat/utils/sessionOrdering';
import { getActiveSurfaceId, isSurfaceChangedError } from '@/infrastructure/peer-device/deviceSurface';
import { notificationService } from '@/shared/notification-system';
import type { ContextItem } from '@/shared/types/context';
import type { ComposerPresentation } from '@/flow_chat/utils/composerPresentation';
import type { SuperAgentOverview } from '@/core/super-agent';
import {
  announceSuperAgentMessageSubmitted,
  prepareSuperAgentSubmission,
} from './superAgentSubmission';
import {
  buildChiefFirstTurnPrompt,
  isActiveDelegationStatus,
  isActiveWorkerStatus,
  type AssistantViewItem,
  type QuoteDraft,
} from './superAgentViewModel';

const CHIEF_DRAFT_SENTINEL_SESSION_ID = '__super_agent_chief_draft__';

function migrateSentinelComposerDraft(
  fromSessionId: string,
  toSessionId: string,
  surfaceId: string,
): void {
  if (!toSessionId || fromSessionId === toSessionId) return;
  const composer = sessionComposerStore.getState();
  const source = composer.getDraft(fromSessionId, surfaceId);
  const target = composer.getDraft(toSessionId, surfaceId);
  const hasSourceContent =
    source.value.length > 0
    || source.contexts.length > 0
    || Object.keys(source.pendingLargePastes).length > 0;
  const targetIsEmpty =
    target.value.length === 0
    && target.contexts.length === 0
    && Object.keys(target.pendingLargePastes).length === 0;
  if (!hasSourceContent || !targetIsEmpty) return;

  if (source.value.length > 0) {
    composer.setValue(toSessionId, source.value, surfaceId);
  }
  if (source.contexts.length > 0) {
    composer.setContexts(toSessionId, source.contexts, surfaceId);
  }
  if (Object.keys(source.pendingLargePastes).length > 0) {
    composer.setPendingLargePastes(toSessionId, source.pendingLargePastes, surfaceId);
  }
  composer.clearDraft(fromSessionId);
}

export interface SuperAgentChiefPaneProps {
  chiefDisplayName: string;
  chiefSessionId: string | null;
  newChatNonce: number;
  onSessionIdChange: (sessionId: string | null) => void;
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
  newChatNonce,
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
  const [draftSessionId, setDraftSessionId] = useState<string | null>(null);
  const [briefingDismissed, setBriefingDismissed] = useState(false);
  const lastNewChatNonceRef = useRef(newChatNonce);
  const draftSessionIdRef = useRef<string | null>(draftSessionId);
  draftSessionIdRef.current = draftSessionId;
  const onSessionIdChangeRef = useRef(onSessionIdChange);
  onSessionIdChangeRef.current = onSessionIdChange;
  const onClearQuoteRef = useRef(onClearQuote);
  onClearQuoteRef.current = onClearQuote;
  const hostWorkspaceRef = useRef(hostWorkspace);
  hostWorkspaceRef.current = hostWorkspace;
  const overviewRef = useRef(overview);
  overviewRef.current = overview;
  const assistantsRef = useRef(assistants);
  assistantsRef.current = assistants;
  const quoteDraftRef = useRef(quoteDraft);
  quoteDraftRef.current = quoteDraft;
  const chiefDisplayNameRef = useRef(chiefDisplayName);
  chiefDisplayNameRef.current = chiefDisplayName;
  const chiefSessionIdRef = useRef(chiefSessionId);
  chiefSessionIdRef.current = chiefSessionId;

  // When hostWorkspace is ready:
  // 1) If chiefSessionId exists, verify it belongs to hostWorkspace and hydrate history.
  // 2) Otherwise (unless user explicitly requested a blank chat), keep any active blank draft
  //    already bound to hostWorkspace, else try the latest Chief session or reserve a real
  //    workspace-bound draft so ChatInput shows Chief's real engine & models.
  useEffect(() => {
    if (!isActive || !hostWorkspace?.id || !hostWorkspace.rootPath) return;
    let cancelled = false;
    const forceBlank = newChatNonce !== lastNewChatNonceRef.current;
    lastNewChatNonceRef.current = newChatNonce;
    const hostWorkspaceId = hostWorkspace.id;
    const hostWorkspaceRootPath = hostWorkspace.rootPath;

    const syncSession = async () => {
      try {
        if (chiefSessionId && !forceBlank) {
          let session = flowChatStore.getState().sessions.get(chiefSessionId);
          if (session && session.workspaceId && session.workspaceId !== hostWorkspaceId) {
            // Stale persisted session from an older build bound to a non-Chief assistant workspace.
            if (!cancelled) onSessionIdChangeRef.current(null);
          } else {
            if (!session || session.externalPlaceholder) {
              const ok = await flowChatStore.ensurePersistedSessionMetadata(
                chiefSessionId,
                hostWorkspaceId,
              );
              if (cancelled) return;
              if (!ok) {
                onSessionIdChangeRef.current(null);
              } else {
                session = flowChatStore.getState().sessions.get(chiefSessionId);
              }
            }
            if (
              !cancelled
              && session?.isHistorical
              && (session.historyState === 'metadata-only' || session.historyState === 'failed')
            ) {
              await flowChatManager.hydrateSessionHistoryForDetail(chiefSessionId);
            }
            if (!cancelled && session) {
              setDraftSessionId(null);
              return;
            }
          }
        }

        if (!forceBlank && !chiefSessionId && draftSessionIdRef.current) {
          const existingDraft = flowChatStore.getState().sessions.get(draftSessionIdRef.current);
          if (
            existingDraft
            && (!existingDraft.workspaceId || existingDraft.workspaceId === hostWorkspaceId)
          ) {
            // Preserve the user's in-progress blank draft instead of replacing it
            // or snapping back to a previous session while they are typing.
            return;
          }
        }

        if (!forceBlank) {
          const existingChiefSessions = [...flowChatStore.getState().sessions.values()].filter(
            (s) =>
              sessionBelongsToWorkspaceNavRow(s, hostWorkspaceId)
              && !s.isTransient
              && s.persistedStatus !== 'archived'
              && s.sessionKind !== 'subagent',
          );
          existingChiefSessions.sort(compareSessionsForDisplay);
          const latest = existingChiefSessions[0];
          if (latest && !cancelled) {
            if (!chiefSessionId && !draftSessionIdRef.current) {
              migrateSentinelComposerDraft(CHIEF_DRAFT_SENTINEL_SESSION_ID, latest.sessionId, surfaceId);
            }
            setDraftSessionId(null);
            onSessionIdChangeRef.current(latest.sessionId);
            return;
          }
        } else {
          setDraftSessionId(null);
        }

        if (typeof flowChatManager.createChatDraft === 'function') {
          const reserved = await flowChatManager.createChatDraft({
            workspaceId: hostWorkspaceId,
            workspacePath: hostWorkspaceRootPath,
          });
          if (!cancelled && reserved) {
            migrateSentinelComposerDraft(CHIEF_DRAFT_SENTINEL_SESSION_ID, reserved, surfaceId);
            setDraftSessionId(reserved);
          }
        }
      } catch {
        // Non-fatal: keep clean draft sentinel fallback.
      }
    };

    void syncSession();
    return () => {
      cancelled = true;
    };
  }, [chiefSessionId, hostWorkspace?.id, hostWorkspace?.rootPath, isActive, newChatNonce, surfaceId]);

  const activeSessionId = chiefSessionId || draftSessionId;
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;

  const sendChiefMessage = useCallback(async (
    rawText: string,
    displayOverride?: string,
    contexts: readonly ContextItem[] = [],
    composerPresentation: ComposerPresentation | null = null,
  ) => {
    const trimmed = rawText.trim();
    if ((!trimmed && contexts.length === 0) || sendingRef.current) return;
    const currentHostWorkspace = hostWorkspaceRef.current;
    if (!currentHostWorkspace) {
      const error = new Error('未找到可用的 Chief 助理工作区，请稍候或在配置中启用。');
      notificationService.error(error.message);
      throw error;
    }

    const activeQuote = quoteDraftRef.current;
    sendingRef.current = true;

    try {
      let sessionId = activeSessionIdRef.current;
      const existing = sessionId ? flowChatStore.getState().sessions.get(sessionId) : undefined;
      const belongsToChief = !existing?.workspaceId || existing.workspaceId === currentHostWorkspace.id;
      if (!sessionId || !existing || !belongsToChief) {
        sessionId = await flowChatManager.createChatSession({
          workspaceId: currentHostWorkspace.id,
          workspacePath: currentHostWorkspace.rootPath,
        });
      }
      if (sessionId !== chiefSessionIdRef.current) {
        onSessionIdChangeRef.current(sessionId);
      }
      setDraftSessionId(null);

      const currentSession = flowChatStore.getState().sessions.get(sessionId);
      const isFirstTurn = (currentSession?.dialogTurns.length ?? 0) === 0;
      const prepared = await prepareSuperAgentSubmission({
        sessionId,
        rawText,
        displayOverride,
        contexts,
        composerPresentation,
        transformDisplayText: (base) => (activeQuote ? `[引用: ${activeQuote.label}]\n${base}` : base),
        transformModelText: (baseModelText) => {
          const quotedModelText = activeQuote
            ? `[引用上下文: ${activeQuote.text}]\n${baseModelText}`
            : baseModelText;
          return isFirstTurn
            ? buildChiefFirstTurnPrompt({
                chiefDisplayName: chiefDisplayNameRef.current,
                overview: overviewRef.current,
                assistants: assistantsRef.current,
                userText: quotedModelText,
              })
            : quotedModelText;
        },
      });
      if (!prepared) return;

      await flowChatManager.sendMessage(
        prepared.modelMessage,
        sessionId,
        prepared.displayMessage,
        undefined,
        undefined,
        prepared.options,
      );
      if (activeQuote) onClearQuoteRef.current();
      announceSuperAgentMessageSubmitted(sessionId);
    } catch (error) {
      if (!isSurfaceChangedError(error)) {
        notificationService.error(
          error instanceof Error ? error.message : '发送消息失败，请稍后重试。',
        );
      }
      throw error;
    } finally {
      sendingRef.current = false;
    }
  }, []);

  const handleComposerSubmit = useCallback(async (submission: ChatInputSubmission) => {
    await sendChiefMessage(
      submission.text,
      submission.displayText,
      submission.contexts,
      submission.composerPresentation,
    );
  }, [sendChiefMessage]);

  const chatInputRegistration = useMemo<ChatInputRegistration>(() => ({
    registrationId: 'super-agent-chief',
    placeholder: `直接给 ${chiefDisplayName} 下指令，例如：让某位助理整理资料，或做一次全局巡检…`,
    workspacePath: hostWorkspace?.rootPath ?? '',
    onSubmit: handleComposerSubmit,
  }), [chiefDisplayName, handleComposerSubmit, hostWorkspace?.rootPath]);

  const sessionRef = useMemo(
    () => ({
      sessionId: activeSessionId || CHIEF_DRAFT_SENTINEL_SESSION_ID,
      surfaceId,
    }),
    [activeSessionId, surfaceId],
  );

  const runningCount = useMemo(() => {
    if (!overview) return 0;
    const workers = overview.workers.filter((w) => isActiveWorkerStatus(w.status)).length;
    const delegations = (overview.delegations ?? []).filter((d) => isActiveDelegationStatus(d.status)).length;
    return workers + delegations;
  }, [overview]);

  const pendingApprovals = overview?.pendingApprovals.filter((a) => a.status === 'pending').length ?? 0;

  // Stage 3: Proactive 3-line continuity briefing whenever live work, approvals, alerts,
  // or recent deliveries exist so the user can resume in 3 seconds flat.
  const continuityBriefing = useMemo(() => {
    if (!overview) return null;
    const activeDelegations = (overview.delegations ?? []).filter((d) => isActiveDelegationStatus(d.status));
    const activeWorkers = overview.workers.filter((w) => isActiveWorkerStatus(w.status));
    const alerts = overview.activeAlerts.filter((a) => a.status === 'active');
    const interrupted = overview.workers.filter((w) => w.status === 'interrupted' && !w.supersededBy);
    const recentDone = (overview.delegations ?? [])
      .filter((d) => d.status === 'completed' || d.status === 'failed')
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];

    const hasSignal =
      runningCount > 0
      || pendingApprovals > 0
      || alerts.length > 0
      || interrupted.length > 0
      || Boolean(recentDone);
    if (!hasSignal) return null;

    const ownerName = (id: string) =>
      assistants.find((a) => a.id === id || a.workspaceId === id)?.displayLabel ?? id;

    const badgeLabel =
      runningCount > 0
        ? `${runningCount} 进行中`
        : recentDone?.status === 'failed'
          ? '交付异常'
          : recentDone
            ? '最近交付'
            : '团队态势';

    const titleText = (() => {
      if (recentDone) {
        return `${ownerName(recentDone.targetAssistantId)} · ${recentDone.title}`;
      }
      if (runningCount > 0) {
        const activeOwners = Array.from(
          new Set([
            ...activeDelegations.map((d) => ownerName(d.targetAssistantId)),
            ...activeWorkers.map((w) => ownerName(w.leadAssistantId)),
          ]),
        ).slice(0, 3);
        return activeOwners.length ? `${activeOwners.join('、')} 正在推进` : `${runningCount} 项在途任务`;
      }
      return '当前无在途异步任务';
    })();

    const line2Parts: string[] = [];
    if (pendingApprovals > 0) line2Parts.push(`${pendingApprovals} 项待你拍板`);
    if (alerts.length > 0) line2Parts.push(`${alerts.length} 条预警（${alerts[0].title}）`);
    if (interrupted.length > 0) line2Parts.push(`${interrupted.length} 项中断待恢复`);
    const line2 = line2Parts.length > 0 ? line2Parts.join(' · ') : '运行健康 · 暂无阻塞或冲突';

    const nextPrompt =
      pendingApprovals > 0
        ? '请帮我逐项梳理当前待拍板交付的核心改动与风险，给出建议拍板顺序。'
        : alerts.length > 0
          ? '请基于当前活跃预警与在途任务，给我一份简洁的处理建议。'
          : '请基于最近的交付回流和团队状态，用三句话帮我接续下一步最值得推进的事。';

    return {
      badgeLabel,
      titleText,
      line2,
      hasUrgent: pendingApprovals > 0 || alerts.length > 0 || interrupted.length > 0,
      nextPrompt,
    };
  }, [assistants, overview, pendingApprovals, runningCount]);

  const quickPrompts = useMemo(() => {
    const firstAssistant = assistants[0]?.name ?? '助理';
    const secondAssistant = assistants.find((a) => a.engine !== assistants[0]?.engine)?.name ?? assistants[1]?.name;
    const reviewPrompt = secondAssistant
      ? `请帮我安排「实现 + 异构独立挑刺」接力：先让 ${firstAssistant} 实现目标，完成后用 dependsOnMissionIds 自动接力给 ${secondAssistant} 做只读评审挑刺，全流程结束后汇总给我。目标：……`
      : `请帮我梳理当前待办，并安排 ${firstAssistant} 优先推进最重要的一项。`;
    const racePrompt = secondAssistant
      ? `请发起「多模型赛马」：用同一 workflowId 同时派给 ${firstAssistant} 和 ${secondAssistant} 独立给出方案，双方完成后横向对照优缺点并推荐一个落地方向。题目：……`
      : `请帮我对比两个实现思路的利弊，给出推荐方案。`;

    return [
      {
        title: '全局态势简报',
        desc: '汇总各助理近期进展、待拍板与风险提醒',
        prompt: '给我一份当前所有助理的全局进度简报，重点标出待我拍板和近期要注意的风险。',
      },
      {
        title: '实现 + 异构挑刺',
        desc: '一位落地、另一位不同引擎自动接力评审',
        prompt: reviewPrompt,
      },
      {
        title: '多模型并行赛马',
        desc: '多位异构助理同步解题，完成后横向对照',
        prompt: racePrompt,
      },
      {
        title: '一键全局巡检',
        desc: '排查停滞任务、跨助理冲突与异常提醒',
        prompt: '请立刻执行一次全局巡检（super_agent_patrol），检查有没有停滞任务、跨助理冲突或临期提醒。',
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
              onClick={() => { void sendChiefMessage(item.prompt).catch(() => {}); }}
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
      {continuityBriefing && !briefingDismissed && (
        <div
          className={`sa2-briefing ${continuityBriefing.hasUrgent ? 'sa2-briefing--urgent' : ''}`}
          data-testid="sa-continuity-briefing"
        >
          <div className="sa2-briefing__badge-icon" aria-hidden="true">
            <Sparkles size={13} />
          </div>

          <div className="sa2-briefing__body">
            <div className="sa2-briefing__top">
              <span className="sa2-briefing__tag">{continuityBriefing.badgeLabel}</span>
              <span className="sa2-briefing__title" title={continuityBriefing.titleText}>
                {continuityBriefing.titleText}
              </span>
            </div>
            <div className="sa2-briefing__sub">
              <span
                className={`sa2-briefing__dot ${
                  continuityBriefing.hasUrgent ? 'sa2-briefing__dot--warn' : 'sa2-briefing__dot--ok'
                }`}
              />
              <span className="sa2-briefing__sub-text" title={continuityBriefing.line2}>
                {continuityBriefing.line2}
              </span>
            </div>
          </div>

          <div className="sa2-briefing__actions">
            <button
              type="button"
              className="sa2-briefing__cta"
              title={`让 ${chiefDisplayName} 接续复盘`}
              onClick={() => { void sendChiefMessage(continuityBriefing.nextPrompt).catch(() => {}); }}
            >
              <span>接续复盘</span>
              <ArrowRight size={11} />
            </button>
            <button
              type="button"
              className="sa2-icon-btn sa2-briefing__close"
              title="收起简报"
              aria-label="收起简报"
              onClick={() => setBriefingDismissed(true)}
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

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
