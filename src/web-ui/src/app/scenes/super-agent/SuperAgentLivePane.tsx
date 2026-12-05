import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  ArrowUp,
  Columns2,
  ExternalLink,
  Eye,
  GitBranch,
  MessageSquare,
  Plus,
  RotateCcw,
  Square,
} from 'lucide-react';
import { Button } from '@openbitfun/ui';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import ChatPane from '@/app/scenes/session/ChatPane';
import type { ChatInputRegistration, ChatInputSubmission } from '@/flow_chat/components/chatInputRegistration';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { openBackgroundWorkerSession } from '@/flow_chat/services/openBackgroundWorkerSession';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import {
  compareSessionsForDisplay,
  sessionBelongsToWorkspaceNavRow,
} from '@/flow_chat/utils/sessionOrdering';
import { getActiveSurfaceId, isSurfaceChangedError } from '@/infrastructure/peer-device/deviceSurface';
import { notificationService } from '@/shared/notification-system';
import {
  localizeMissionStatus,
  localizeWorkerStatus,
  type DelegationRecord,
  type MissionRecord,
  type SuperAgentOverview,
  type WorkerRunRecord,
} from '@/core/super-agent';
import {
  deriveMissionEffectiveStatus,
  isActiveDelegationStatus,
  matchesAssistantId,
  shortEngineBadge,
  type AssistantViewItem,
  type LiveTarget,
} from './superAgentViewModel';

const LIVE_DRAFT_SENTINEL_PREFIX = '__super_agent_live_draft__';

export interface SuperAgentLivePaneProps {
  target: LiveTarget;
  overview: SuperAgentOverview | null;
  assistants: AssistantViewItem[];
  liveAssistants?: AssistantViewItem[];
  busyAction: string | null;
  isActive: boolean;
  isDraggingSplit: boolean;
  steerDrafts: Partial<Record<string, string>>;
  onSteerDraftChange: (workerId: string, value: string) => void;
  onClearSteerDraft: (workerId: string, expected: string) => void;
  onBackToOps: () => void;
  onOpenLiveTarget?: (target: LiveTarget) => void;
  onOpenWorkflowMission?: (missionId: string) => void;
  onOpenPreviewForMission?: (missionId: string) => void;
  onQuoteToChief: (label: string, text?: string) => void;
  onOpenFullScreenAssistant: (workspaceId: string) => void;
  onSteerWorker: (workerId: string, content: string) => Promise<boolean>;
  onResumeWorker: (workerId: string) => Promise<void>;
  onCancelMission?: (missionId: string) => void;
  onRetryMission?: (mission: MissionRecord) => void;
}

const SuperAgentLivePane: React.FC<SuperAgentLivePaneProps> = ({
  target,
  overview,
  assistants,
  liveAssistants,
  busyAction,
  isActive,
  isDraggingSplit,
  steerDrafts,
  onSteerDraftChange,
  onClearSteerDraft,
  onBackToOps,
  onOpenLiveTarget,
  onOpenWorkflowMission,
  onOpenPreviewForMission,
  onQuoteToChief,
  onOpenFullScreenAssistant,
  onSteerWorker,
  onResumeWorker,
  onCancelMission,
  onRetryMission,
}) => {
  const { t } = useTranslation('scenes/profile');
  const surfaceId = getActiveSurfaceId();
  const [createdSessionByKey, setCreatedSessionByKey] = useState<Record<string, string>>({});
  const [draftSessionByKey, setDraftSessionByKey] = useState<Record<string, string>>({});
  const [forceDraftKey, setForceDraftKey] = useState<string | null>(null);
  const [storeVersion, setStoreVersion] = useState(0);
  const [dualSplitOpen, setDualSplitOpen] = useState(false);
  const [secondaryAssistantId, setSecondaryAssistantId] = useState<string | null>(null);
  const sendingRef = useRef(false);

  // Re-evaluate latest workspace session when FlowChatStore updates
  useEffect(() => {
    return flowChatStore.subscribe(() => {
      setStoreVersion((v) => v + 1);
    });
  }, []);

  const resolved = useMemo(() => {
    const missions = overview?.missions ?? [];
    const workers = overview?.workers ?? [];
    const delegations = overview?.delegations ?? [];
    const approvals = overview?.pendingApprovals ?? [];

    let mission: MissionRecord | undefined;
    let worker: WorkerRunRecord | undefined;
    let assistant: AssistantViewItem | undefined;
    let delegation: DelegationRecord | undefined;

    if (target.type === 'assistant') {
      assistant = assistants.find((a) => a.id === target.assistantId);
      delegation = delegations.find(
        (d) =>
          (matchesAssistantId(d.targetAssistantId, assistant ?? { id: target.assistantId })
            || d.targetWorkspaceId === assistant?.workspaceId)
          && Boolean(d.sessionId)
          && isActiveDelegationStatus(d.status),
      );
      if (delegation) {
        mission = missions.find((m) => m.id === delegation!.missionId);
      } else {
        mission = missions.find(
          (m) =>
            matchesAssistantId(m.leadAssistantId, assistant ?? { id: target.assistantId })
            && (m.status === 'running' || m.status === 'needs_approval'),
        );
      }
      if (mission) {
        worker = workers.find((w) => w.missionId === mission!.id && !w.supersededBy);
      }
    } else if (target.type === 'mission') {
      mission = missions.find((m) => m.id === target.missionId);
      delegation = delegations.find((d) => d.missionId === target.missionId);
      worker = workers.find((w) => w.missionId === target.missionId && !w.supersededBy);
      if (mission) {
        assistant = assistants.find((a) => matchesAssistantId(mission!.leadAssistantId, a));
      }
    } else {
      worker = workers.find((w) => w.id === target.workerId);
      if (worker) {
        mission = missions.find((m) => m.id === worker!.missionId);
        delegation = delegations.find((d) => d.missionId === worker!.missionId);
        assistant = assistants.find((a) => matchesAssistantId(worker!.leadAssistantId, a));
      }
    }

    const effectiveStatus = mission
      ? deriveMissionEffectiveStatus(mission, workers, delegation, approvals)
      : undefined;

    return { assistant, mission, worker, delegation, effectiveStatus };
  }, [assistants, overview, target]);

  const targetKey = useMemo(() => {
    if (target.type === 'assistant') return `assistant:${target.assistantId}`;
    if (target.type === 'mission') return `mission:${target.missionId}`;
    return `worker:${target.workerId}`;
  }, [target]);

  // Resolve real sessionId: explicit created > delegation.sessionId > latest session for assistant workspace > reserved workspace draft
  const resolvedSessionId = useMemo(() => {
    void storeVersion;
    if (forceDraftKey === targetKey) return draftSessionByKey[targetKey] ?? null;
    if (createdSessionByKey[targetKey]) return createdSessionByKey[targetKey];
    if (resolved.delegation?.sessionId) return resolved.delegation.sessionId;
    if (target.type === 'assistant' && resolved.assistant?.workspaceId) {
      const sessions = [...flowChatStore.getState().sessions.values()].filter((s) =>
        sessionBelongsToWorkspaceNavRow(s, resolved.assistant!.workspaceId)
        && !s.isTransient
        && s.persistedStatus !== 'archived'
        && s.sessionKind !== 'subagent',
      );
      sessions.sort(compareSessionsForDisplay);
      if (sessions[0]) return sessions[0].sessionId;
    }
    return draftSessionByKey[targetKey] ?? null;
  }, [createdSessionByKey, draftSessionByKey, forceDraftKey, resolved.assistant, resolved.delegation?.sessionId, storeVersion, target.type, targetKey]);

  const ownerWorkspaceId = resolved.delegation?.targetWorkspaceId ?? resolved.assistant?.workspaceId;
  const ownerWorkspacePath = resolved.assistant?.workspacePath;

  // When opening a direct 1v1 assistant view with no existing session yet, reserve a real draft
  // bound to that assistant's workspace so ChatInput displays the assistant's own engine & models.
  useEffect(() => {
    if (
      !isActive
      || target.type !== 'assistant'
      || resolvedSessionId
      || !ownerWorkspaceId
      || !ownerWorkspacePath
      || typeof flowChatManager.createChatDraft !== 'function'
    ) {
      return;
    }
    let cancelled = false;
    void flowChatManager
      .createChatDraft({ workspaceId: ownerWorkspaceId, workspacePath: ownerWorkspacePath })
      .then((sid) => {
        if (!cancelled && sid) {
          setDraftSessionByKey((prev) => ({ ...prev, [targetKey]: sid }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isActive, ownerWorkspaceId, ownerWorkspacePath, resolvedSessionId, target.type, targetKey]);

  // Ensure persisted session metadata & history are hydrated when inspecting a live session
  useEffect(() => {
    if (!resolvedSessionId || !isActive) return;
    let cancelled = false;
    const hydrate = async () => {
      try {
        let session = flowChatStore.getState().sessions.get(resolvedSessionId);
        if ((!session || session.externalPlaceholder) && ownerWorkspaceId) {
          const ok = await flowChatStore.ensurePersistedSessionMetadata(resolvedSessionId, ownerWorkspaceId);
          if (cancelled || !ok) return;
          session = flowChatStore.getState().sessions.get(resolvedSessionId);
        }
        if (
          !cancelled
          && session?.isHistorical
          && (session.historyState === 'metadata-only' || session.historyState === 'failed')
        ) {
          await flowChatManager.hydrateSessionHistoryForDetail(resolvedSessionId);
        }
      } catch {
        // Non-fatal: fallback UI handles missing session gracefully
      }
    };
    void hydrate();
    return () => {
      cancelled = true;
    };
  }, [isActive, ownerWorkspaceId, resolvedSessionId]);

  const handleOpenFullScreen = useCallback(async () => {
    try {
      if (resolvedSessionId) {
        await openBackgroundWorkerSession(resolvedSessionId, ownerWorkspaceId);
        return;
      }
      if (ownerWorkspaceId) {
        onOpenFullScreenAssistant(ownerWorkspaceId);
      }
    } catch (error) {
      if (!isSurfaceChangedError(error)) {
        notificationService.error(t('superAgent.mc.openChatFailed'));
      }
    }
  }, [onOpenFullScreenAssistant, ownerWorkspaceId, resolvedSessionId, t]);

  const handleCreateAssistantDraft = useCallback(() => {
    setForceDraftKey(targetKey);
    setCreatedSessionByKey((prev) => {
      const next = { ...prev };
      delete next[targetKey];
      return next;
    });
  }, [targetKey]);

  const handleLiveSubmit = useCallback(async (submission: ChatInputSubmission) => {
    const trimmed = submission.text.trim();
    if (!trimmed || sendingRef.current) return;
    if (!ownerWorkspaceId || !ownerWorkspacePath) {
      notificationService.error('该助理未绑定本地工作区，暂时无法直接发起对话。');
      return;
    }
    sendingRef.current = true;
    try {
      let sid = resolvedSessionId;
      const existing = sid ? flowChatStore.getState().sessions.get(sid) : undefined;
      if (!sid || !existing) {
        sid = await flowChatManager.createChatSession({
          workspaceId: ownerWorkspaceId,
          workspacePath: ownerWorkspacePath,
        });
        setForceDraftKey(null);
        setCreatedSessionByKey((prev) => ({ ...prev, [targetKey]: sid! }));
      }
      await flowChatManager.sendMessage(trimmed, sid, submission.displayText);
    } catch (error) {
      if (!isSurfaceChangedError(error)) {
        notificationService.error(error instanceof Error ? error.message : '发送消息失败');
      }
    } finally {
      sendingRef.current = false;
    }
  }, [ownerWorkspaceId, ownerWorkspacePath, resolvedSessionId, targetKey]);

  const chatInputRegistration = useMemo<ChatInputRegistration>(() => ({
    registrationId: `super-agent-live:${targetKey}`,
    placeholder: resolved.assistant
      ? `直接对 ${resolved.assistant.displayLabel} 现场插话或纠偏…`
      : '输入消息…',
    workspacePath: ownerWorkspacePath ?? '',
    onSubmit: handleLiveSubmit,
  }), [handleLiveSubmit, ownerWorkspacePath, resolved.assistant, targetKey]);

  const canRenderChatPane = Boolean(resolvedSessionId || (target.type === 'assistant' && ownerWorkspaceId && ownerWorkspacePath));

  const sessionRef = useMemo(
    () => ({
      sessionId: resolvedSessionId || `${LIVE_DRAFT_SENTINEL_PREFIX}:${targetKey}`,
      surfaceId,
    }),
    [resolvedSessionId, surfaceId, targetKey],
  );

  const activeWorkerId = resolved.worker?.id;
  const steerInput = activeWorkerId ? steerDrafts[activeWorkerId] ?? '' : '';

  const handleSteerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = steerInput.trim();
    if (!text || !resolved.worker) return;
    const workerId = resolved.worker.id;
    const delivered = await onSteerWorker(workerId, text);
    if (delivered) {
      onClearSteerDraft(workerId, steerInput);
    }
  };

  const titleLabel = resolved.assistant
    ? `${resolved.assistant.displayLabel} · 实时现场`
    : resolved.mission?.title ?? '任务现场';

  const quoteSummary = resolved.mission
    ? `${resolved.assistant?.displayLabel ?? ''}现场：${resolved.mission.title}`
    : `${resolved.assistant?.displayLabel ?? '助理'} 1v1 现场`;

  const switcherAssistants = liveAssistants ?? assistants;
  const secondaryCandidates = useMemo(
    () => switcherAssistants.filter((a) => a.id !== resolved.assistant?.id && a.workspaceId && a.workspacePath),
    [resolved.assistant?.id, switcherAssistants],
  );
  const secondaryAssistant = useMemo(() => {
    if (!dualSplitOpen) return null;
    if (secondaryAssistantId) {
      const exact = secondaryCandidates.find((a) => a.id === secondaryAssistantId);
      if (exact) return exact;
    }
    return secondaryCandidates[0] ?? null;
  }, [dualSplitOpen, secondaryAssistantId, secondaryCandidates]);

  const secondarySessionId = useMemo(() => {
    void storeVersion;
    if (!secondaryAssistant?.workspaceId) return null;
    const activeDelegation = (overview?.delegations ?? []).find(
      (d) =>
        (matchesAssistantId(d.targetAssistantId, secondaryAssistant)
          || d.targetWorkspaceId === secondaryAssistant.workspaceId)
        && Boolean(d.sessionId)
        && isActiveDelegationStatus(d.status),
    );
    if (activeDelegation?.sessionId) return activeDelegation.sessionId;
    const sessions = [...flowChatStore.getState().sessions.values()].filter((s) =>
      sessionBelongsToWorkspaceNavRow(s, secondaryAssistant.workspaceId)
      && !s.isTransient
      && s.persistedStatus !== 'archived'
      && s.sessionKind !== 'subagent',
    );
    sessions.sort(compareSessionsForDisplay);
    return sessions[0]?.sessionId ?? null;
  }, [overview?.delegations, secondaryAssistant, storeVersion]);

  const handleSecondarySubmit = useCallback(async (submission: ChatInputSubmission) => {
    const trimmed = submission.text.trim();
    if (!trimmed || !secondaryAssistant?.workspaceId || !secondaryAssistant.workspacePath) return;
    try {
      let sid = secondarySessionId;
      const existing = sid ? flowChatStore.getState().sessions.get(sid) : undefined;
      if (!sid || !existing) {
        sid = await flowChatManager.createChatSession({
          workspaceId: secondaryAssistant.workspaceId,
          workspacePath: secondaryAssistant.workspacePath,
        });
      }
      await flowChatManager.sendMessage(trimmed, sid, submission.displayText);
    } catch (error) {
      if (!isSurfaceChangedError(error)) {
        notificationService.error(error instanceof Error ? error.message : '发送消息失败');
      }
    }
  }, [secondaryAssistant, secondarySessionId]);

  const secondaryChatInputRegistration = useMemo<ChatInputRegistration>(() => ({
    registrationId: `super-agent-live-secondary:${secondaryAssistant?.id ?? 'none'}`,
    placeholder: secondaryAssistant
      ? `直接对 ${secondaryAssistant.displayLabel} 补充指令…`
      : '输入消息…',
    workspacePath: secondaryAssistant?.workspacePath ?? '',
    onSubmit: handleSecondarySubmit,
  }), [handleSecondarySubmit, secondaryAssistant]);

  const secondarySessionRef = useMemo(
    () => ({
      sessionId:
        secondarySessionId || `${LIVE_DRAFT_SENTINEL_PREFIX}:secondary:${secondaryAssistant?.id ?? 'none'}`,
      surfaceId,
    }),
    [secondaryAssistant?.id, secondarySessionId, surfaceId],
  );

  const canSteerCurrentWorker = Boolean(
    resolved.worker && (resolved.worker.status === 'running' || resolved.worker.status === 'waiting'),
  );
  const canResumeCurrentWorker = Boolean(
    resolved.worker && (resolved.worker.status === 'interrupted' || resolved.worker.status === 'failed'),
  );

  return (
    <div className="sa2-live-pane" data-testid="sa-live-pane">
      <div className="sa2-live-header">
        <div className="sa2-live-header__left">
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="sa-live-back-btn"
            onClick={onBackToOps}
          >
            <ArrowLeft size={12} />
            返回面板
          </Button>

          {resolved.assistant && (
            <span className="sa2-live-avatar" aria-hidden="true">
              <AssistantAvatar
                size={22}
                presetId={resolved.assistant.avatarPresetId}
                emoji={resolved.assistant.avatarEmoji}
                stableKey={resolved.assistant.id}
                name={resolved.assistant.name}
                status={
                  resolved.assistant.status === 'running'
                    ? 'running'
                    : resolved.assistant.status === 'warn'
                      ? 'attention'
                      : 'idle'
                }
              />
            </span>
          )}
          <span className="sa2-live-title" title={titleLabel}>{titleLabel}</span>

          {resolved.effectiveStatus && (
            <span className="sa2-pill sa2-pill--accent">
              {localizeMissionStatus(resolved.effectiveStatus, t)}
            </span>
          )}
        </div>

        <div className="sa2-live-header__actions">
          {resolved.mission && onOpenWorkflowMission && (
            <button
              type="button"
              className="sa2-ghost-btn"
              onClick={() => onOpenWorkflowMission(resolved.mission!.id)}
              title="在工作流图中定位此任务"
            >
              <GitBranch size={11} />
              工作流
            </button>
          )}
          {resolved.mission && onOpenPreviewForMission && (
            <button
              type="button"
              className="sa2-ghost-btn"
              onClick={() => onOpenPreviewForMission(resolved.mission!.id)}
              title="查看该任务的产物预览"
            >
              <Eye size={11} />
              预览
            </button>
          )}
          {secondaryCandidates.length > 0 && (
            <button
              type="button"
              className={`sa2-ghost-btn ${dualSplitOpen ? 'sa2-ghost-btn--accent' : ''}`}
              data-testid="sa-live-dual-split-btn"
              onClick={() => setDualSplitOpen((prev) => !prev)}
              title={dualSplitOpen ? '关闭双现场同屏' : '开启双现场同屏监控'}
            >
              <Columns2 size={11} />
              双现场
            </button>
          )}
          {resolved.mission && resolved.effectiveStatus === 'running' && onCancelMission && (
            <button
              type="button"
              className="sa2-ghost-btn sa2-ghost-btn--danger"
              disabled={busyAction === `cancel:${resolved.mission.id}`}
              onClick={() => onCancelMission(resolved.mission!.id)}
              title="中止当前任务"
            >
              <Square size={11} />
              中止
            </button>
          )}
          {target.type === 'assistant' && resolvedSessionId && (
            <button
              type="button"
              className="sa2-ghost-btn"
              onClick={handleCreateAssistantDraft}
              title="与该助理开启新对话"
            >
              <Plus size={12} />
              新对话
            </button>
          )}
          <button
            type="button"
            className="sa2-ghost-btn"
            data-testid="sa-live-quote-btn"
            onClick={() => onQuoteToChief(quoteSummary, resolved.mission?.title ?? quoteSummary)}
          >
            引用给总管
          </button>
          {(resolvedSessionId || ownerWorkspaceId) && (
            <button
              type="button"
              className="sa2-icon-btn"
              onClick={() => void handleOpenFullScreen()}
              title="在主会话区全屏打开"
              aria-label="在主会话区全屏打开"
            >
              <ExternalLink size={13} />
            </button>
          )}
        </div>
      </div>

      {resolved.mission && (
        <div className="sa2-live-banner">
          <span className="sa2-live-banner__text" title={resolved.mission.title}>
            当前任务：<strong>{resolved.mission.title}</strong>
          </span>
          <span className="sa2-live-banner__meta">
            {resolved.assistant?.engineLabel ?? (resolved.worker ? shortEngineBadge(resolved.worker.engine) : '')}
          </span>
        </div>
      )}

      {canRenderChatPane ? (
        <div className={`sa2-live-split-body ${dualSplitOpen && secondaryAssistant ? 'is-dual' : ''}`}>
          <div className="sa2-chat-host">
            <ChatPane
              sessionRef={sessionRef}
              viewId="super-agent-live"
              presentation="compact"
              width={0}
              isFullscreen={false}
              isSceneActive={isActive}
              isDragging={isDraggingSplit}
              workspacePath={ownerWorkspacePath}
              showChatInput
              resizeSuspended={isDraggingSplit}
              emptyState={
                <div className="sa2-empty-mini sa2-empty-mini--live">
                  <p>
                    {resolved.assistant
                      ? `还没有和 ${resolved.assistant.displayLabel} 展开会话，直接在下方发消息即可开始 1v1 对话。`
                      : '直接在下方发消息即可开始对话。'}
                  </p>
                </div>
              }
              chatInputRegistration={chatInputRegistration}
            />
          </div>

          {dualSplitOpen && secondaryAssistant && (
            <div className="sa2-live-secondary" data-testid="sa-live-secondary-pane">
              <div className="sa2-live-secondary__bar">
                <div className="sa2-live-secondary__tabs">
                  <span className="sa2-live-secondary__label">副现场</span>
                  {secondaryCandidates.map((cand) => (
                    <button
                      key={cand.id}
                      type="button"
                      className={`sa2-filter-chip ${secondaryAssistant.id === cand.id ? 'is-active' : ''}`}
                      onClick={() => setSecondaryAssistantId(cand.id)}
                    >
                      {cand.displayLabel}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="sa2-ghost-btn"
                  onClick={() => onOpenLiveTarget?.({ type: 'assistant', assistantId: secondaryAssistant.id })}
                >
                  切为主现场
                </button>
              </div>
              <div className="sa2-chat-host">
                <ChatPane
                  sessionRef={secondarySessionRef}
                  viewId="super-agent-live-secondary"
                  presentation="compact"
                  width={0}
                  isFullscreen={false}
                  isSceneActive={isActive}
                  isDragging={isDraggingSplit}
                  workspacePath={secondaryAssistant.workspacePath}
                  showChatInput
                  resizeSuspended={isDraggingSplit}
                  emptyState={
                    <div className="sa2-empty-mini sa2-empty-mini--live">
                      <p>副现场直连 {secondaryAssistant.displayLabel}，可直接发消息。</p>
                    </div>
                  }
                  chatInputRegistration={secondaryChatInputRegistration}
                />
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="sa2-worker-detail">
          {resolved.worker ? (
            <>
              <div className="sa2-card">
                <div className="sa2-card-top">
                  <span className="sa2-card-meta">
                    {shortEngineBadge(resolved.worker.engine)} · {resolved.worker.roleName}
                  </span>
                  <span className="sa2-pill sa2-pill--muted">
                    {localizeWorkerStatus(resolved.worker.status, t)}
                  </span>
                </div>
                <h4 className="sa2-card-title">{resolved.worker.title}</h4>
                {resolved.worker.mandate.goal && (
                  <p className="sa2-card-summary">目标：{resolved.worker.mandate.goal}</p>
                )}
                {resolved.worker.mandate.doneMeans && (
                  <p className="sa2-card-summary">验收标准：{resolved.worker.mandate.doneMeans}</p>
                )}
              </div>

              {resolved.worker.handoff && (
                <div className="sa2-card">
                  <h4 className="sa2-card-title">交付摘要</h4>
                  <p className="sa2-card-summary">{resolved.worker.handoff.summary}</p>
                  {resolved.worker.handoff.filesChanged.length > 0 && (
                    <div className="sa2-diff-box">
                      {resolved.worker.handoff.filesChanged.join('\n')}
                    </div>
                  )}
                  {resolved.worker.handoff.pitfalls.length > 0 && (
                    <p className="sa2-card-summary">
                      注意事项：{resolved.worker.handoff.pitfalls.join('；')}
                    </p>
                  )}
                </div>
              )}

              {canResumeCurrentWorker && (
                <div className="sa2-worker-actions">
                  <Button
                    type="button"
                    variant="primary"
                    size="xs"
                    disabled={busyAction === `resume:${resolved.worker.id}`}
                    onClick={() => void onResumeWorker(resolved.worker!.id)}
                  >
                    <RotateCcw size={12} />
                    重新执行
                  </Button>
                </div>
              )}

              {canSteerCurrentWorker && (
                <form className="sa2-steer-form" onSubmit={(e) => void handleSteerSubmit(e)}>
                  <input
                    type="text"
                    value={steerInput}
                    onChange={(e) => {
                      onSteerDraftChange(resolved.worker!.id, e.target.value);
                    }}
                    placeholder={`直接给 ${resolved.worker.roleName} 补充纠偏指令…`}
                    data-testid="sa-worker-steer-input"
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    size="xs"
                    disabled={!steerInput.trim() || busyAction === `steer:${resolved.worker.id}`}
                  >
                    <ArrowUp size={12} />
                    发送
                  </Button>
                </form>
              )}
            </>
          ) : resolved.mission ? (
            <div className="sa2-card sa2-mission-detail-card" data-testid="sa-live-mission-detail">
              <div className="sa2-card-top">
                <span className="sa2-card-meta">
                  {resolved.assistant?.displayLabel ?? resolved.mission.leadAssistantId}
                  {resolved.assistant?.engineLabel ? ` · ${resolved.assistant.engineLabel}` : ''}
                </span>
                {resolved.effectiveStatus && (
                  <span
                    className={`sa2-pill ${
                      resolved.effectiveStatus === 'failed'
                        ? 'sa2-pill--danger'
                        : resolved.effectiveStatus === 'completed'
                          ? 'sa2-pill--ok'
                          : 'sa2-pill--muted'
                    }`}
                  >
                    {localizeMissionStatus(resolved.effectiveStatus, t)}
                  </span>
                )}
              </div>

              <h4 className="sa2-card-title">{resolved.mission.title}</h4>

              {resolved.delegation?.lastReport && (
                <div className="sa2-detail-alert">
                  <strong>执行反馈：</strong>
                  <span>{resolved.delegation.lastReport}</span>
                </div>
              )}

              {resolved.mission.workspacePath && (
                <div className="sa2-diff-box">
                  目标目录：{resolved.mission.workspacePath}
                </div>
              )}

              {resolved.mission.summary && (
                <div className="sa2-mission-detail-body">
                  {resolved.mission.summary}
                </div>
              )}

              <div className="sa2-worker-actions" style={{ marginTop: 12, flexWrap: 'wrap' }}>
                {onRetryMission && (resolved.effectiveStatus === 'failed' || resolved.effectiveStatus === 'cancelled') && (
                  <Button
                    type="button"
                    variant="primary"
                    size="xs"
                    disabled={busyAction === 'dispatch'}
                    data-testid="sa-live-retry-btn"
                    onClick={() => onRetryMission(resolved.mission!)}
                  >
                    <RotateCcw size={12} />
                    一键重新派发
                  </Button>
                )}
                {resolved.assistant?.workspaceId && onOpenLiveTarget && (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => onOpenLiveTarget({ type: 'assistant', assistantId: resolved.assistant!.id })}
                  >
                    <MessageSquare size={12} />
                    直连 {resolved.assistant.displayLabel} 现场
                  </Button>
                )}
                <button
                  type="button"
                  className="sa2-ghost-btn"
                  onClick={() =>
                    onQuoteToChief(
                      `排查任务：${resolved.mission!.title}`,
                      `${resolved.mission!.title}\n${resolved.delegation?.lastReport ?? ''}\n${resolved.mission!.summary ?? ''}`,
                    )
                  }
                >
                  发给总管排查
                </button>
              </div>
            </div>
          ) : (
            <div className="sa2-empty-mini">
              该任务暂未绑定可交互对话流。
              {resolved.assistant && (
                <div style={{ marginTop: 10 }}>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => onOpenFullScreenAssistant(resolved.assistant!.workspaceId ?? resolved.assistant!.id)}
                  >
                    打开 {resolved.assistant.displayLabel} 主会话
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default SuperAgentLivePane;
