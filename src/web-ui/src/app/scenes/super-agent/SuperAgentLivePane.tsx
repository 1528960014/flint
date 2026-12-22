import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive, ArrowLeft, ArrowUp, ExternalLink, Eye, MessageSquare, Plus, RotateCcw, Square } from 'lucide-react';
import { Button } from '@openbitfun/ui';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import { DelegationActiveJobsStrip, DelegationProgressLine } from './DelegationProgressLine';
import { MissionExecutionSettings, type DispatchSettingsSeed } from './ExecutionSettings';
import ChatPane from '@/app/scenes/session/ChatPane';
import type { ChatInputRegistration, ChatInputSubmission } from '@/flow_chat/components/chatInputRegistration';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { openBackgroundWorkerSession } from '@/flow_chat/services/openBackgroundWorkerSession';
import {
  announceSuperAgentMessageSubmitted,
  prepareSuperAgentSubmission,
} from './superAgentSubmission';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { sessionComposerStore } from '@/flow_chat/store/sessionComposerStore';
import {
  compareSessionsForDisplay,
  sessionBelongsToWorkspaceNavRow,
} from '@/flow_chat/utils/sessionOrdering';
import { getActiveSurfaceId, getActiveSurfaceScope, isSurfaceChangedError } from '@/infrastructure/peer-device/deviceSurface';
import { notificationService } from '@/shared/notification-system';
import {
  localizeMissionStatus,
  localizeWorkerStatus,
  superAgentApi,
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
  busyAction: string | null;
  isActive: boolean;
  isDraggingSplit: boolean;
  steerDrafts: Partial<Record<string, string>>;
  onSteerDraftChange: (workerId: string, value: string) => void;
  onClearSteerDraft: (workerId: string, expected: string) => void;
  onBackToOps: () => void;
  onOpenLiveTarget?: (target: LiveTarget) => void;
  hasMissionArtifacts?: boolean;
  onOpenPreviewForMission?: (missionId: string) => void;
  hasAssistantArtifacts?: boolean;
  onOpenPreviewForAssistant?: (assistantId: string) => void;
  onQuoteToChief: (label: string, text?: string) => void;
  onOpenFullScreenAssistant: (workspaceId: string) => void;
  onSteerWorker: (workerId: string, content: string) => Promise<boolean>;
  onResumeWorker: (workerId: string) => Promise<void>;
  onCancelMission?: (missionId: string) => void;
  onConfigureDispatch?: (seed: DispatchSettingsSeed) => void;
  onRetryMission?: (mission: MissionRecord) => void;
}

const SuperAgentLivePane: React.FC<SuperAgentLivePaneProps> = ({
  target,
  overview,
  assistants,
  busyAction,
  isActive,
  isDraggingSplit,
  steerDrafts,
  onSteerDraftChange,
  onClearSteerDraft,
  onBackToOps,
  onOpenLiveTarget,
  hasMissionArtifacts = false,
  onOpenPreviewForMission,
  hasAssistantArtifacts = false,
  onOpenPreviewForAssistant,
  onQuoteToChief,
  onOpenFullScreenAssistant,
  onSteerWorker,
  onResumeWorker,
  onCancelMission,
  onConfigureDispatch,
  onRetryMission,
}) => {
  const { t } = useTranslation('scenes/profile');
  const surfaceId = getActiveSurfaceId();
  const [createdSessionByKey, setCreatedSessionByKey] = useState<Record<string, string>>({});
  const [draftSessionByKey, setDraftSessionByKey] = useState<Record<string, string>>({});
  const [forceDraftKey, setForceDraftKey] = useState<string | null>(null);
  const [storeVersion, setStoreVersion] = useState(0);
  const sendingRef = useRef(false);

  // Re-evaluate latest workspace session only when session membership or status changes
  // (not on every streaming text chunk across unrelated sessions).
  useEffect(() => {
    const bump = () => setStoreVersion((v) => v + 1);
    if (typeof flowChatStore.subscribeSelector === 'function') {
      return flowChatStore.subscribeSelector(
        (state) => {
          const parts: string[] = [state.activeSessionId ?? '', String(state.sessions.size)];
          state.sessions.forEach((s, id) => {
            parts.push(`${id}:${s.status}:${s.workspaceId ?? ''}:${s.projectWorkspaceId ?? ''}:${s.createdAt ?? 0}`);
          });
          return parts.join('|');
        },
        bump,
      );
    }
    return flowChatStore.subscribe(bump);
  }, []);

  const listed = useMemo(() => {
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
      // The ledger is ordered by last activity. Do not move the user's composer
      // between two concurrent sessions whenever their heartbeats trade places.
      delegation = delegations.filter((d) =>
        (matchesAssistantId(d.targetAssistantId, assistant ?? { id: target.assistantId })
          || (assistant?.workspaceId && d.targetWorkspaceId === assistant.workspaceId))
        && d.sessionId && isActiveDelegationStatus(d.status),
      ).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
        || a.delegationId.localeCompare(b.delegationId))[0];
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

  // The overview is a list, not a source of full reports/mandates. Hydrate
  // only the selected detail on capable hosts; never replace live bindings or
  // apply an old response after a target/surface switch.
  const detailId = isActive && overview?.historyTotals && target.type !== 'assistant'
    ? (target.type === 'mission' ? target.missionId : listed.worker?.missionId)
    : undefined;
  // Streaming heartbeats bump `delegation.updatedAt` on every model round. The
  // detail pull is only needed for structural state (reports, lifecycle
  // transitions, rebinding), so the revision key must exclude those heartbeats —
  // otherwise every progress event would refetch the full mission detail over IPC.
  const revision = [
    listed.mission?.updatedAt, listed.mission?.status, listed.mission?.summary,
    listed.delegation?.status, listed.delegation?.sessionId, listed.delegation?.turnId,
    listed.delegation?.summary, listed.delegation?.lastReport,
    listed.worker?.status, listed.worker?.retryRound, listed.worker?.finishedAt, listed.worker?.supersededBy,
  ].join(':');
  const [detail, setDetail] = useState<{
    scope: ReturnType<typeof getActiveSurfaceScope>; id: string; revision: string;
    mission?: MissionRecord; delegation?: DelegationRecord; workers: WorkerRunRecord[];
  }>();
  const scope = getActiveSurfaceScope();
  useEffect(() => {
    if (!detailId) { setDetail(undefined); return; }
    let cancelled = false;
    void superAgentApi.overview(detailId).then(data => {
      if (!cancelled && scope.isCurrent()) setDetail({
        scope, id: detailId, revision,
        mission: data.missions.find(m => m.id === detailId),
        delegation: data.delegations?.find(d => d.missionId === detailId),
        workers: data.workers.filter(w => w.missionId === detailId),
      });
    }).catch((error: unknown) => {
      if (!cancelled && scope.isCurrent() && !isSurfaceChangedError(error)) {
        notificationService.error(error instanceof Error ? error.message : String(error));
      }
    });
    return () => { cancelled = true; };
  }, [detailId, revision, scope]);
  const resolved = useMemo(() => {
    if (!detail || detail.id !== detailId || detail.scope !== scope || detail.revision !== revision) return listed;
    const worker = target.type === 'worker'
      ? detail.workers.find(w => w.id === target.workerId)
      : detail.workers.find(w => !w.supersededBy);
    return {
      ...listed,
      mission: detail.mission ?? listed.mission,
      worker: worker ?? listed.worker,
      delegation: detail.delegation && listed.delegation
        ? { ...listed.delegation, summary: detail.delegation.summary, lastReport: detail.delegation.lastReport }
        : listed.delegation ?? detail.delegation,
    };
  }, [listed, detailId, detail, revision, scope, target]);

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

  const showingAssignedSession = target.type !== 'assistant' || !resolved.delegation
    || resolvedSessionId === resolved.delegation.sessionId;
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
          const sentinelId = `${LIVE_DRAFT_SENTINEL_PREFIX}:${targetKey}`;
          const composer = sessionComposerStore.getState();
          const source = composer.getDraft(sentinelId, surfaceId);
          const targetDraft = composer.getDraft(sid, surfaceId);
          if (
            targetDraft.value.length === 0
            && targetDraft.contexts.length === 0
            && Object.keys(targetDraft.pendingLargePastes).length === 0
            && (source.value.length > 0 || source.contexts.length > 0 || Object.keys(source.pendingLargePastes).length > 0)
          ) {
            if (source.value.length > 0) composer.setValue(sid, source.value, surfaceId);
            if (source.contexts.length > 0) composer.setContexts(sid, source.contexts, surfaceId);
            if (Object.keys(source.pendingLargePastes).length > 0) {
              composer.setPendingLargePastes(sid, source.pendingLargePastes, surfaceId);
            }
            composer.clearDraft(sentinelId);
          }
          setDraftSessionByKey((prev) => ({ ...prev, [targetKey]: sid }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isActive, ownerWorkspaceId, ownerWorkspacePath, resolvedSessionId, surfaceId, target.type, targetKey]);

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

  const ownerWorkspaceIdRef = useRef(ownerWorkspaceId);
  ownerWorkspaceIdRef.current = ownerWorkspaceId;
  const ownerWorkspacePathRef = useRef(ownerWorkspacePath);
  ownerWorkspacePathRef.current = ownerWorkspacePath;
  const resolvedSessionIdRef = useRef(resolvedSessionId);
  resolvedSessionIdRef.current = resolvedSessionId;
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;

  const handleLiveSubmit = useCallback(async (submission: ChatInputSubmission) => {
    const trimmed = submission.text.trim();
    const contexts = submission.contexts ?? [];
    if ((!trimmed && contexts.length === 0) || sendingRef.current) return;
    const currentWorkspaceId = ownerWorkspaceIdRef.current;
    const currentWorkspacePath = ownerWorkspacePathRef.current;
    if (!currentWorkspaceId || !currentWorkspacePath) {
      const error = new Error('该助理未绑定本地工作区，暂时无法直接发起对话。');
      notificationService.error(error.message);
      throw error;
    }
    sendingRef.current = true;
    try {
      let sid = resolvedSessionIdRef.current;
      const existing = sid ? flowChatStore.getState().sessions.get(sid) : undefined;
      if (!sid || !existing) {
        sid = await flowChatManager.createChatSession({
          workspaceId: currentWorkspaceId,
          workspacePath: currentWorkspacePath,
        });
        const currentTargetKey = targetKeyRef.current;
        setForceDraftKey(null);
        setCreatedSessionByKey((prev) => ({ ...prev, [currentTargetKey]: sid! }));
      }
      const prepared = await prepareSuperAgentSubmission({
        sessionId: sid,
        rawText: submission.text,
        displayOverride: submission.displayText,
        contexts,
        composerPresentation: submission.composerPresentation,
      });
      if (!prepared) return;

      await flowChatManager.sendMessage(
        prepared.modelMessage,
        sid,
        prepared.displayMessage,
        undefined,
        undefined,
        prepared.options,
      );
      announceSuperAgentMessageSubmitted(sid);
    } catch (error) {
      if (!isSurfaceChangedError(error)) {
        notificationService.error(error instanceof Error ? error.message : '发送消息失败');
      }
      throw error;
    } finally {
      sendingRef.current = false;
    }
  }, []);

  const assistantDisplayLabel = resolved.assistant?.displayLabel;
  const chatInputRegistration = useMemo<ChatInputRegistration>(() => ({
    registrationId: `super-agent-live:${targetKey}`,
    placeholder: assistantDisplayLabel
      ? `直接对 ${assistantDisplayLabel} 现场插话或纠偏…`
      : '输入消息…',
    workspacePath: ownerWorkspacePath ?? '',
    onSubmit: handleLiveSubmit,
  }), [assistantDisplayLabel, handleLiveSubmit, ownerWorkspacePath, targetKey]);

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

  const canSteerCurrentWorker = Boolean(
    resolved.worker && (resolved.worker.status === 'running' || resolved.worker.status === 'waiting'),
  );
  const canResumeCurrentWorker = Boolean(
    resolved.worker && (resolved.worker.status === 'interrupted' || resolved.worker.status === 'failed'),
  );
  const isInterruptedMission = resolved.effectiveStatus === 'interrupted';
  const canResumeInterruptedWorker = Boolean(
    isInterruptedMission && !resolved.delegation && resolved.worker?.status === 'interrupted',
  );
  const handleInterruptedRetry = () => {
    if (canResumeInterruptedWorker && resolved.worker) {
      void onResumeWorker(resolved.worker.id);
    } else if (resolved.mission && onRetryMission) {
      onRetryMission(resolved.mission);
    }
  };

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
            <span
              className={`sa2-pill ${
                resolved.effectiveStatus === 'interrupted' || resolved.effectiveStatus === 'needs_approval'
                  ? 'sa2-pill--warn'
                  : resolved.effectiveStatus === 'failed'
                    ? 'sa2-pill--danger'
                    : resolved.effectiveStatus === 'completed'
                      ? 'sa2-pill--ok'
                      : resolved.effectiveStatus === 'cancelled'
                        ? 'sa2-pill--muted'
                        : 'sa2-pill--accent'
              }`}
            >
              {localizeMissionStatus(resolved.effectiveStatus, t)}
            </span>
          )}
        </div>

        <div className="sa2-live-header__actions">
          {resolved.mission && hasMissionArtifacts && onOpenPreviewForMission ? (
            <button
              type="button"
              className="sa2-ghost-btn"
              data-testid="sa-live-preview-btn"
              onClick={() => onOpenPreviewForMission(resolved.mission!.id)}
              title="查看该任务的产物预览"
            >
              <Eye size={11} />
              预览
            </button>
          ) : resolved.assistant && hasAssistantArtifacts && onOpenPreviewForAssistant ? (
            <button
              type="button"
              className="sa2-ghost-btn"
              data-testid="sa-live-assistant-preview-btn"
              onClick={() => onOpenPreviewForAssistant(resolved.assistant!.id)}
              title={`查看 ${resolved.assistant.displayLabel} 的产物`}
            >
              <Eye size={11} />
              看产物
            </button>
          ) : null}
          {resolved.mission && (resolved.effectiveStatus === 'running' || resolved.effectiveStatus === 'planned') && onCancelMission && (
            <button
              type="button"
              className="sa2-ghost-btn sa2-ghost-btn--danger"
              data-testid="sa-live-cancel-btn"
              disabled={busyAction === `cancel:${resolved.mission.id}`}
              onClick={() => onCancelMission(resolved.mission!.id)}
              title="中止当前任务"
            >
              <Square size={11} />
              中止
            </button>
          )}
          {resolved.mission && isInterruptedMission && (canResumeInterruptedWorker || onRetryMission) && (
            <button
              type="button"
              className="sa2-ghost-btn sa2-ghost-btn--accent"
              data-testid="sa-live-header-retry-btn"
              disabled={
                canResumeInterruptedWorker && resolved.worker
                  ? busyAction === `resume:${resolved.worker.id}`
                  : busyAction === 'dispatch'
              }
              onClick={handleInterruptedRetry}
              title={canResumeInterruptedWorker ? '恢复中断的子任务' : '重派此中断任务'}
            >
              <RotateCcw size={11} />
              重试
            </button>
          )}
          {resolved.mission && isInterruptedMission && onCancelMission && (
            <button
              type="button"
              className="sa2-ghost-btn sa2-ghost-btn--danger"
              data-testid="sa-live-cancel-btn"
              disabled={busyAction === `cancel:${resolved.mission.id}`}
              onClick={() => onCancelMission(resolved.mission!.id)}
              title="关闭并归档此中断任务"
            >
              <Archive size={11} />
              关闭归档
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

      {showingAssignedSession && resolved.mission && (
        <div className="sa2-live-banner">
          <span className="sa2-live-banner__text" title={resolved.mission.title}>
            当前任务：<strong>{resolved.mission.title}</strong>
          </span>
          <span className="sa2-live-banner__meta">
            {resolved.assistant?.engineLabel ?? (resolved.worker ? shortEngineBadge(resolved.worker.engine) : '')}
          </span>
        </div>
      )}

      {showingAssignedSession && resolved.mission && (resolved.delegation || resolved.worker) && (
        <div className="sa2-live-telemetry">
          {target.type !== 'worker' && resolved.delegation
            && (resolved.delegation.progress || resolved.delegation.activeJobs?.length) && (
            <>
              <DelegationProgressLine
                progress={resolved.delegation.progress}
                activeJobs={resolved.delegation.activeJobs}
                delegationId={resolved.delegation.delegationId}
              />
              <DelegationActiveJobsStrip jobs={resolved.delegation.activeJobs} />
            </>
          )}
          <MissionExecutionSettings mission={resolved.mission} worker={resolved.worker}
            delegation={target.type === 'worker' ? undefined : resolved.delegation} onConfigure={onConfigureDispatch}
          />
        </div>
      )}

      {canRenderChatPane ? (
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
                  {resolved.worker.status === 'interrupted' && resolved.mission && onCancelMission && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      data-testid="sa-live-archive-btn"
                      disabled={busyAction === `cancel:${resolved.mission.id}`}
                      onClick={() => onCancelMission(resolved.mission!.id)}
                    >
                      <Archive size={12} />
                      关闭归档
                    </Button>
                  )}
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
                        : resolved.effectiveStatus === 'interrupted' || resolved.effectiveStatus === 'needs_approval'
                          ? 'sa2-pill--warn'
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
                {onRetryMission && (
                  resolved.effectiveStatus === 'failed'
                  || resolved.effectiveStatus === 'cancelled'
                  || resolved.effectiveStatus === 'interrupted'
                ) && (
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
                {resolved.effectiveStatus === 'interrupted' && onCancelMission && (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={busyAction === `cancel:${resolved.mission.id}`}
                    data-testid="sa-live-archive-btn"
                    onClick={() => onCancelMission(resolved.mission!.id)}
                  >
                    <Archive size={12} />
                    关闭归档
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
