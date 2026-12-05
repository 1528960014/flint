import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Plus,
  Radar,
  RefreshCw,
  Send,
  SlidersHorizontal,
} from 'lucide-react';
import { Button } from '@openbitfun/ui';
import {
  BUILTIN_SUBAGENT_TEMPLATES,
  ensureChiefAssistantWorkspace,
  findChiefAssistantWorkspace,
  isChiefAssistantWorkspace,
  resolveChiefDisplayName,
  useSuperAgentStore,
  type ApprovalItem,
  type DispatchMissionRequest,
  type MissionRecord,
} from '@/core/super-agent';
import {
  getActiveSurfaceId,
  isSurfaceChangedError,
} from '@/infrastructure/peer-device/deviceSurface';
import { useWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { resolveAssistantName } from '@/shared/utils/assistantName';
import { notificationService } from '@/shared/notification-system';
import { useSceneStore } from '@/app/stores/sceneStore';
import { useNurseryStore } from '@/app/scenes/profile/nurseryStore';
import DispatchMissionModal, {
  type AssistantDispatchOption,
  type ProjectRepoOption,
} from './DispatchMissionModal';
import SuperAgentChiefPane from './SuperAgentChiefPane';
import SuperAgentOpsPanel from './SuperAgentOpsPanel';
import SuperAgentLivePane from './SuperAgentLivePane';
import {
  colorForAssistant,
  isActiveDelegationStatus,
  isActiveWorkerStatus,
  loadHiddenMissionIds,
  loadPersistedChiefSessionId,
  loadSplitRatio,
  matchesAssistantId,
  saveHiddenMissionIds,
  savePersistedChiefSessionId,
  saveSplitRatio,
  shortEngineBadge,
  type AssistantViewItem,
  type LiveTarget,
  type QuoteDraft,
  type RightOpsTab,
} from './superAgentViewModel';
import './SuperAgentScene.scss';

export interface SuperAgentSceneProps {
  isActive?: boolean;
}

function actionErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : fallback;
}

const SuperAgentScene: React.FC<SuperAgentSceneProps> = ({ isActive = true }) => {
  const { t } = useTranslation('scenes/profile');
  const {
    allAssistantWorkspacesList,
    openedWorkspacesList,
    normalWorkspacesList,
    setActiveWorkspace,
  } = useWorkspaceContext();

  const overview = useSuperAgentStore((s) => s.overview);
  const storeError = useSuperAgentStore((s) => s.error);
  const busyAction = useSuperAgentStore((s) => s.busyAction);
  const searchResult = useSuperAgentStore((s) => s.searchResult);
  const searching = useSuperAgentStore((s) => s.searching);
  const refresh = useSuperAgentStore((s) => s.refresh);
  const ensureSubscribed = useSuperAgentStore((s) => s.ensureSubscribed);
  const dispatchMission = useSuperAgentStore((s) => s.dispatchMission);
  const cancelMission = useSuperAgentStore((s) => s.cancelMission);
  const resolveApprovals = useSuperAgentStore((s) => s.resolveApprovals);
  const resumeWorker = useSuperAgentStore((s) => s.resumeWorker);
  const steerWorker = useSuperAgentStore((s) => s.steerWorker);
  const runPatrol = useSuperAgentStore((s) => s.runPatrol);
  const dismissAlert = useSuperAgentStore((s) => s.dismissAlert);
  const searchChiefMemory = useSuperAgentStore((s) => s.searchChiefMemory);
  const clearSearch = useSuperAgentStore((s) => s.clearSearch);

  useEffect(() => ensureSubscribed(), [ensureSubscribed]);

  const surfaceId = getActiveSurfaceId();
  const [chiefSessionId, setChiefSessionId] = useState<string | null>(() =>
    loadPersistedChiefSessionId(surfaceId),
  );
  const [newChatNonce, setNewChatNonce] = useState(0);
  const [hiddenMissionIds, setHiddenMissionIds] = useState<string[]>(() =>
    loadHiddenMissionIds(surfaceId),
  );
  const [rightTab, setRightTab] = useState<RightOpsTab>('board');
  const [liveTarget, setLiveTarget] = useState<LiveTarget | null>(null);
  const [quoteDraft, setQuoteDraft] = useState<QuoteDraft | null>(null);
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [steerDrafts, setSteerDrafts] = useState<Partial<Record<string, string>>>({});
  const [ensuredChiefWorkspace, setEnsuredChiefWorkspace] = useState<{
    id: string;
    rootPath: string;
    harnessType?: string;
  } | null>(null);
  const autoProvisionChiefRef = useRef(false);

  // Resizable 2-pane split (default 58% / 42%)
  const [splitRatio, setSplitRatio] = useState<number>(() => loadSplitRatio());
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const latestRatioRef = useRef(splitRatio);
  latestRatioRef.current = splitRatio;

  // Reload persisted Chief session & hidden mission list when surface switches
  useEffect(() => {
    setChiefSessionId(loadPersistedChiefSessionId(surfaceId));
    setHiddenMissionIds(loadHiddenMissionIds(surfaceId));
  }, [surfaceId]);

  const handleChiefSessionChange = useCallback(
    (nextSessionId: string | null) => {
      setChiefSessionId(nextSessionId);
      savePersistedChiefSessionId(surfaceId, nextSessionId);
    },
    [surfaceId],
  );

  // Resolve the real L2 Chief assistant workspace instead of grabbing an arbitrary peer assistant.
  const chiefWorkspace = useMemo(
    () =>
      findChiefAssistantWorkspace(openedWorkspacesList ?? [])
      ?? findChiefAssistantWorkspace(allAssistantWorkspacesList ?? []),
    [allAssistantWorkspacesList, openedWorkspacesList],
  );

  useEffect(() => {
    if (chiefWorkspace || autoProvisionChiefRef.current || !isActive) return;
    // Only auto-provision when running in a real host with workspaceManager available.
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
    autoProvisionChiefRef.current = true;
    void ensureChiefAssistantWorkspace(overview?.chiefConfig)
      .then((ws) => {
        setEnsuredChiefWorkspace({
          id: ws.id,
          rootPath: ws.rootPath,
          harnessType: ws.harnessType,
        });
      })
      .catch(() => {
        autoProvisionChiefRef.current = false;
      });
  }, [chiefWorkspace, isActive, overview?.chiefConfig]);

  const chiefDisplayName = resolveChiefDisplayName(
    overview?.chiefConfig.displayName,
    t('chief.title'),
  );
  const chiefEngineBadge = shortEngineBadge(
    chiefWorkspace?.harnessType ?? ensuredChiefWorkspace?.harnessType ?? overview?.chiefConfig.engine,
  );

  // Build unified assistant roster:
  // - `assistants`: live peer assistants (excludes L2 Chief itself and ghost profiles without local workspaces)
  // - `allKnownAssistants`: includes historical profiles so old missions/memories still resolve names & colors
  const { assistants, allKnownAssistants } = useMemo<{
    assistants: AssistantViewItem[];
    allKnownAssistants: AssistantViewItem[];
  }>(() => {
    const rawLive: Array<{
      id: string;
      name: string;
      engine: string;
      workspaceId?: string;
      workspacePath?: string;
      profile?: NonNullable<typeof overview>['profiles'][number];
    }> = [];
    const rawHistorical: typeof rawLive = [];
    const seen = new Set<string>();

    const profilesById = new Map((overview?.profiles ?? []).map((p) => [p.assistantId, p]));

    for (const ws of allAssistantWorkspacesList ?? []) {
      const id = ws.assistantId?.trim() || ws.id;
      seen.add(id);
      seen.add(ws.id);
      if (isChiefAssistantWorkspace(ws)) {
        continue;
      }
      const profile = profilesById.get(id) ?? profilesById.get(ws.id);
      const name = resolveAssistantName(ws, t('shared:agents.Claw'));
      const engine = ws.harnessType?.trim() || profile?.engine || 'Standard';
      rawLive.push({
        id,
        name,
        engine,
        workspaceId: ws.id,
        workspacePath: ws.rootPath,
        profile,
      });
    }

    for (const profile of overview?.profiles ?? []) {
      if (!seen.has(profile.assistantId)) {
        seen.add(profile.assistantId);
        rawHistorical.push({
          id: profile.assistantId,
          name: profile.displayName || profile.assistantId,
          engine: profile.engine || 'Standard',
          profile,
        });
      }
    }

    const workers = overview?.workers ?? [];
    const delegations = overview?.delegations ?? [];
    const approvals = overview?.pendingApprovals ?? [];
    const missions = overview?.missions ?? [];

    const buildViewItems = (items: typeof rawLive): AssistantViewItem[] => {
      const nameCounts = new Map<string, number>();
      for (const item of items) {
        nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1);
      }

      return items.map((item) => {
        const engineLabel = shortEngineBadge(item.engine);
        const duplicate = (nameCounts.get(item.name) ?? 0) > 1;
        const disambig = duplicate ? engineLabel : '';
        const displayLabel = disambig ? `${item.name} · ${disambig}` : item.name;
        const stub = { id: item.id, workspaceId: item.workspaceId, name: item.name };

        const activeWorkers = workers.filter(
          (w) => matchesAssistantId(w.leadAssistantId, stub) && isActiveWorkerStatus(w.status),
        );
        const activeDelegations = delegations.filter(
          (d) =>
            (matchesAssistantId(d.targetAssistantId, stub) || d.targetWorkspaceId === item.workspaceId)
            && isActiveDelegationStatus(d.status),
        );
        const pendingApprovals = approvals.filter(
          (a) => matchesAssistantId(a.leadAssistantId, stub) && a.status === 'pending',
        );
        const activeCount = activeWorkers.length + activeDelegations.length;
        const status: AssistantViewItem['status'] =
          activeCount > 0 ? 'running' : pendingApprovals.length > 0 ? 'warn' : 'idle';

        const runningMission = missions.find(
          (m) => matchesAssistantId(m.leadAssistantId, stub) && (m.status === 'running' || m.status === 'needs_approval'),
        );
        const currentTask =
          activeDelegations[0]?.title
          ?? activeWorkers[0]?.title
          ?? runningMission?.title
          ?? '';

        const specialty =
          item.profile?.specialties?.length
            ? item.profile.specialties.join(' · ')
            : item.profile?.notes?.trim() || '';

        return {
          id: item.id,
          name: item.name,
          disambig,
          displayLabel,
          engine: item.engine,
          engineLabel,
          color: colorForAssistant(item.id),
          workspaceId: item.workspaceId,
          workspacePath: item.workspacePath,
          specialty,
          status,
          activeCount,
          pendingApprovalCount: pendingApprovals.length,
          currentTask,
          profile: item.profile,
        };
      });
    };

    const liveItems = buildViewItems(rawLive);
    const historicalItems = buildViewItems(rawHistorical);
    return {
      assistants: liveItems,
      allKnownAssistants: [...liveItems, ...historicalItems],
    };
  }, [allAssistantWorkspacesList, overview, t]);

  const dispatchAssistants = useMemo<AssistantDispatchOption[]>(
    () =>
      assistants.map((a) => ({
        id: a.id,
        label: a.displayLabel,
        workspaceId: a.workspaceId,
        workspacePath: a.workspacePath,
      })),
    [assistants],
  );

  const projectRepos = useMemo<ProjectRepoOption[]>(
    () =>
      (normalWorkspacesList ?? []).map((ws) => ({
        id: ws.id,
        label: ws.name || ws.rootPath,
        rootPath: ws.rootPath,
      })),
    [normalWorkspacesList],
  );

  const hostWorkspace = useMemo(() => {
    if (chiefWorkspace) {
      return { id: chiefWorkspace.id, rootPath: chiefWorkspace.rootPath };
    }
    if (ensuredChiefWorkspace) {
      return { id: ensuredChiefWorkspace.id, rootPath: ensuredChiefWorkspace.rootPath };
    }
    const first = allAssistantWorkspacesList?.[0];
    return first ? { id: first.id, rootPath: first.rootPath } : null;
  }, [allAssistantWorkspacesList, chiefWorkspace, ensuredChiefWorkspace]);

  const activeLiveAssistantId = useMemo(() => {
    if (!liveTarget) return null;
    if (liveTarget.type === 'assistant') return liveTarget.assistantId;
    if (liveTarget.type === 'mission') {
      const m = overview?.missions.find((x) => x.id === liveTarget.missionId);
      if (!m) return null;
      return assistants.find((a) => matchesAssistantId(m.leadAssistantId, a))?.id ?? null;
    }
    const w = overview?.workers.find((x) => x.id === liveTarget.workerId);
    if (!w) return null;
    return assistants.find((a) => matchesAssistantId(w.leadAssistantId, a))?.id ?? null;
  }, [assistants, liveTarget, overview?.missions, overview?.workers]);

  // Dragging splitter
  const handleResizerMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setIsDraggingSplit(true);
  }, []);

  useEffect(() => {
    if (!isDraggingSplit) return;
    const onMove = (event: MouseEvent) => {
      const el = workspaceRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = ((event.clientX - rect.left) / rect.width) * 100;
      const clamped = Math.max(35, Math.min(72, pct));
      setSplitRatio(clamped);
    };
    const onUp = () => {
      setIsDraggingSplit(false);
      saveSplitRatio(latestRatioRef.current);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [isDraggingSplit]);

  const handleResetSplit = useCallback(() => {
    setSplitRatio(58);
    saveSplitRatio(58);
  }, []);

  // Handlers
  const handleToggleAssistantLive = useCallback((assistantId: string) => {
    setLiveTarget((prev) =>
      prev?.type === 'assistant' && prev.assistantId === assistantId
        ? null
        : { type: 'assistant', assistantId },
    );
  }, []);

  const handleQuoteToChief = useCallback((label: string, text?: string) => {
    setQuoteDraft({
      id: Date.now(),
      label,
      text: text || label,
    });
  }, []);

  const handleNewChiefChat = useCallback(() => {
    handleChiefSessionChange(null);
    setNewChatNonce((n) => n + 1);
    setQuoteDraft(null);
    notificationService.success('已开启新的 Super Agent 对话');
  }, [handleChiefSessionChange]);

  const handleHideMission = useCallback((missionId: string) => {
    setHiddenMissionIds((prev) => {
      if (prev.includes(missionId)) return prev;
      const next = [...prev, missionId];
      saveHiddenMissionIds(surfaceId, next);
      return next;
    });
  }, [surfaceId]);

  const handleClearFailedMissions = useCallback((missionIds: string[]) => {
    if (missionIds.length === 0) return;
    setHiddenMissionIds((prev) => {
      const next = Array.from(new Set([...prev, ...missionIds]));
      saveHiddenMissionIds(surfaceId, next);
      return next;
    });
    notificationService.success(`已清理 ${missionIds.length} 条历史失败/取消记录`);
  }, [surfaceId]);

  const handleRestoreHiddenMissions = useCallback(() => {
    setHiddenMissionIds([]);
    saveHiddenMissionIds(surfaceId, []);
  }, [surfaceId]);

  const handleCancelMission = useCallback(async (missionId: string) => {
    try {
      await cancelMission(missionId);
      notificationService.success('已中止该任务');
    } catch (error) {
      if (!isSurfaceChangedError(error)) {
        notificationService.error(actionErrorMessage(error, '中止任务失败'));
      }
    }
  }, [cancelMission]);

  const handleRetryMission = useCallback(async (mission: MissionRecord) => {
    try {
      const targetAssistant =
        assistants.find((a) => matchesAssistantId(mission.leadAssistantId, a))
        ?? assistants[0];
      if (!targetAssistant) {
        notificationService.error('暂无可用助理承接重派任务');
        return;
      }
      const result = await dispatchMission({
        callerTier: 'chief',
        leadAssistantId: targetAssistant.id,
        title: mission.title,
        summary: mission.summary || undefined,
        workspacePath: mission.workspacePath || undefined,
        kind: 'solo',
        templateIds: [],
      });
      notificationService.success(`已重新派发给 ${targetAssistant.displayLabel}：${mission.title}`);
      if (result?.mission?.id) {
        setLiveTarget({ type: 'mission', missionId: result.mission.id });
      }
    } catch (error) {
      if (!isSurfaceChangedError(error)) {
        notificationService.error(actionErrorMessage(error, '重新派发失败'));
      }
    }
  }, [assistants, dispatchMission]);

  const handleRunPatrol = useCallback(async () => {
    try {
      const surfaced = await runPatrol();
      notificationService.success(t('chief.actions.patrolDone', { count: surfaced.length }));
      if (surfaced.length > 0) {
        setLiveTarget(null);
        setRightTab('alerts');
      }
    } catch (error) {
      if (!isSurfaceChangedError(error)) {
        notificationService.error(t('chief.actions.patrolFailed'));
      }
    }
  }, [runPatrol, t]);

  const handleOpenChiefSettings = useCallback(() => {
    useNurseryStore.getState().openChief();
    useSceneStore.getState().openScene('assistant');
  }, []);

  const handleOpenFullScreenAssistant = useCallback(async (workspaceId: string) => {
    try {
      await setActiveWorkspace(workspaceId);
      useSceneStore.getState().openScene('session');
    } catch {
      useNurseryStore.getState().openAssistant(workspaceId);
      useSceneStore.getState().openScene('assistant');
    }
  }, [setActiveWorkspace]);

  const handleDispatchSubmit = useCallback(async (request: DispatchMissionRequest) => {
    try {
      const result = await dispatchMission(request);
      notificationService.success(t('superAgent.dispatch.dispatchedToast', { title: request.title }));
      if (result?.mission?.id) {
        setLiveTarget({ type: 'mission', missionId: result.mission.id });
      }
    } catch (error) {
      if (!isSurfaceChangedError(error)) {
        notificationService.error(actionErrorMessage(error, t('superAgent.dispatch.failedToast')));
      }
      throw error;
    }
  }, [dispatchMission, t]);

  const handleSingleApproval = useCallback(
    async (item: ApprovalItem, decision: 'approve' | 'reject') => {
      try {
        const res = await resolveApprovals({ approvalIds: [item.id], decision });
        if (res.failedCount > 0) {
          notificationService.error(res.results[0]?.message || t('superAgent.approvals.actionFailed'));
        } else if (res.conflictCount > 0) {
          notificationService.warning(res.results[0]?.message || t('superAgent.approvals.singleConflictToast'));
        } else {
          notificationService.success(
            decision === 'approve'
              ? t('superAgent.approvals.approvedToast')
              : t('superAgent.approvals.rejectedToast'),
          );
        }
      } catch (error) {
        if (!isSurfaceChangedError(error)) {
          notificationService.error(actionErrorMessage(error, t('superAgent.approvals.actionFailed')));
        }
      }
    },
    [resolveApprovals, t],
  );

  const handleApproveAll = useCallback(
    async (items: ApprovalItem[]) => {
      if (items.length === 0) return;
      try {
        const res = await resolveApprovals({
          approvalIds: items.map((i) => i.id),
          decision: 'approve',
        });
        if (res.failedCount > 0) {
          notificationService.error(
            t('superAgent.mc.batchFailedToast', {
              approved: res.approvedCount,
              failed: res.failedCount,
              conflicts: res.conflictCount,
            }),
          );
        } else if (res.conflictCount > 0) {
          notificationService.warning(
            t('superAgent.approvals.batchConflictToast', {
              approved: res.approvedCount,
              conflicts: res.conflictCount,
            }),
          );
        } else {
          notificationService.success(
            t('superAgent.approvals.batchApprovedToast', { approved: res.approvedCount }),
          );
        }
      } catch (error) {
        if (!isSurfaceChangedError(error)) {
          notificationService.error(actionErrorMessage(error, t('superAgent.approvals.actionFailed')));
        }
      }
    },
    [resolveApprovals, t],
  );

  const handleResumeWorker = useCallback(
    async (workerId: string, overrideEngine?: string) => {
      try {
        await resumeWorker({ workerId, overrideEngine: overrideEngine?.trim() || undefined });
        notificationService.success(t('superAgent.recovery.resumedToast'));
      } catch (error) {
        if (!isSurfaceChangedError(error)) {
          notificationService.error(actionErrorMessage(error, t('superAgent.recovery.failedToast')));
        }
      }
    },
    [resumeWorker, t],
  );

  const handleSteerWorker = useCallback(
    async (workerId: string, content: string): Promise<boolean> => {
      try {
        const ok = await steerWorker(workerId, content);
        if (!ok) {
          notificationService.error(t('superAgent.mc.steerNotDelivered'));
          return false;
        }
        notificationService.success(t('superAgent.mc.steerSent', { worker: workerId }));
        return true;
      } catch (error) {
        if (!isSurfaceChangedError(error)) {
          notificationService.error(t('superAgent.mc.steerFailed'));
        }
        return false;
      }
    },
    [steerWorker, t],
  );

  const handleDismissAlert = useCallback(
    async (alertId: string, snoozeSecs?: number) => {
      try {
        if (!(await dismissAlert(alertId, snoozeSecs))) {
          notificationService.error(t('superAgent.mc.alertNotUpdated'));
        }
      } catch (error) {
        if (!isSurfaceChangedError(error)) {
          notificationService.error(t('superAgent.mc.alertActionFailed'));
        }
      }
    },
    [dismissAlert, t],
  );

  const handleSearchMemory = useCallback(
    (query: string, includeSuperseded: boolean) => {
      void searchChiefMemory(query, includeSuperseded).catch((error) => {
        if (!isSurfaceChangedError(error)) {
          notificationService.error(actionErrorMessage(error, t('chief.actions.searchFailed')));
        }
      });
    },
    [searchChiefMemory, t],
  );

  const templates = overview?.templates.length ? overview.templates : BUILTIN_SUBAGENT_TEMPLATES;
  const poolHint = overview
    ? `${overview.poolStats.activeWriteWorkers}/${overview.poolStats.maxConcurrentWriteWorkers} 写槽位`
    : undefined;

  return (
    <div
      className={`super-agent-scene ${isDraggingSplit ? 'super-agent-scene--dragging' : ''}`}
      data-testid="super-agent-scene"
    >
      {/* ── Ultra-clean Topbar (44px) ───────────────────────────────────── */}
      <header className="sa2-topbar">
        <div className="sa2-topbar__left">
          <button
            type="button"
            className="sa2-brand"
            data-testid="sa-brand-home-btn"
            onClick={() => {
              setLiveTarget(null);
              setRightTab('board');
            }}
            title="返回指挥面板"
          >
            <span className="sa2-brand__icon">
              <Radar size={13} />
            </span>
            <span>{chiefDisplayName}</span>
          </button>

          <span className="sa2-engine-chip">{chiefEngineBadge}</span>
          <span className="sa2-divider-v" />

          <nav className="sa2-team-strip" aria-label="助理团队快切">
            {assistants.map((assistant) => {
              const isSelected = activeLiveAssistantId === assistant.id;
              return (
                <button
                  key={assistant.id}
                  type="button"
                  className={`sa2-member-pill ${isSelected ? 'is-active' : ''}`}
                  data-testid={`sa-lead-tab-${assistant.id}`}
                  onClick={() => handleToggleAssistantLive(assistant.id)}
                  title={`${assistant.displayLabel}${assistant.specialty ? ` · ${assistant.specialty}` : ''}（点击在右侧看实时现场）`}
                >
                  <span className={`sa2-dot sa2-dot--${assistant.status}`} />
                  <span>{assistant.name}</span>
                  {assistant.disambig && (
                    <span className="sa2-member-pill__sub">{assistant.disambig}</span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="sa2-topbar__actions">
          <button
            type="button"
            className="sa2-top-btn"
            data-testid="sa-new-chat-btn"
            onClick={handleNewChiefChat}
            title="开启新的 Super Agent 对话"
          >
            <Plus size={13} />
            <span>新对话</span>
          </button>

          <button
            type="button"
            className="sa2-top-btn"
            data-testid="sa-patrol-btn"
            disabled={busyAction === 'patrol'}
            onClick={() => void handleRunPatrol()}
            title="立即执行全局巡检"
          >
            <RefreshCw size={13} />
            <span>巡检</span>
          </button>

          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="sa-open-dispatch-btn"
            onClick={() => setDispatchOpen(true)}
          >
            <Send size={12} />
            <span>派发</span>
          </Button>

          <button
            type="button"
            className="sa2-top-btn sa2-top-btn--icon"
            data-testid="sa-chief-settings-btn"
            onClick={handleOpenChiefSettings}
            title="Super Agent 配置"
            aria-label="Super Agent 配置"
          >
            <SlidersHorizontal size={13} />
          </button>
        </div>
      </header>

      {storeError && (
        <div className="sa2-error-banner" role="alert">
          <span className="sa2-error-banner__msg">
            <AlertTriangle size={13} />
            {t('superAgent.mc.loadErrorBanner', { error: storeError })}
          </span>
          <Button type="button" variant="outline" size="xs" onClick={() => void refresh()}>
            {t('superAgent.mc.retryLoad')}
          </Button>
        </div>
      )}

      {/* ── Main Resizable 2-Pane Split (A + C) ────────────────────────── */}
      <div className="sa2-workspace" ref={workspaceRef}>
        <section
          className="sa2-left-pane"
          style={{ width: `${splitRatio}%` }}
        >
          <SuperAgentChiefPane
            chiefDisplayName={chiefDisplayName}
            chiefSessionId={chiefSessionId}
            newChatNonce={newChatNonce}
            onSessionIdChange={(sid) => handleChiefSessionChange(sid)}
            hostWorkspace={hostWorkspace}
            overview={overview}
            assistants={assistants}
            quoteDraft={quoteDraft}
            onClearQuote={() => setQuoteDraft(null)}
            isActive={isActive}
            isDraggingSplit={isDraggingSplit}
          />
        </section>

        <div
          className={`sa2-resizer ${isDraggingSplit ? 'is-dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整左右比例"
          title="拖动调整左右比例（双击重置）"
          onMouseDown={handleResizerMouseDown}
          onDoubleClick={handleResetSplit}
        />

        <aside className="sa2-right-pane">
          {liveTarget ? (
            <SuperAgentLivePane
              target={liveTarget}
              overview={overview}
              assistants={allKnownAssistants}
              busyAction={busyAction}
              isActive={isActive}
              isDraggingSplit={isDraggingSplit}
              steerDrafts={steerDrafts}
              onSteerDraftChange={(workerId, value) =>
                setSteerDrafts((prev) => ({ ...prev, [workerId]: value }))
              }
              onClearSteerDraft={(workerId, expected) =>
                setSteerDrafts((prev) => {
                  if (prev[workerId] !== expected) return prev;
                  const next = { ...prev };
                  delete next[workerId];
                  return next;
                })
              }
              onBackToOps={() => setLiveTarget(null)}
              onOpenLiveTarget={setLiveTarget}
              onQuoteToChief={handleQuoteToChief}
              onOpenFullScreenAssistant={(wsId) => void handleOpenFullScreenAssistant(wsId)}
              onSteerWorker={handleSteerWorker}
              onResumeWorker={(workerId) => handleResumeWorker(workerId)}
              onCancelMission={(missionId) => void handleCancelMission(missionId)}
              onRetryMission={(mission) => void handleRetryMission(mission)}
            />
          ) : (
            <SuperAgentOpsPanel
              overview={overview}
              assistants={assistants}
              assistantLookup={allKnownAssistants}
              hiddenMissionIds={hiddenMissionIds}
              rightTab={rightTab}
              onRightTabChange={setRightTab}
              busyAction={busyAction}
              searching={searching}
              searchResult={searchResult}
              onOpenLiveTarget={setLiveTarget}
              onQuoteToChief={handleQuoteToChief}
              onApproveSingle={(item, decision) => void handleSingleApproval(item, decision)}
              onApproveAll={(items) => void handleApproveAll(items)}
              onResumeWorker={(workerId, overrideEngine) => void handleResumeWorker(workerId, overrideEngine)}
              onCancelMission={(missionId) => void handleCancelMission(missionId)}
              onRetryMission={(mission) => void handleRetryMission(mission)}
              onHideMission={handleHideMission}
              onClearFailedMissions={handleClearFailedMissions}
              onRestoreHiddenMissions={handleRestoreHiddenMissions}
              onRunPatrol={() => void handleRunPatrol()}
              onDismissAlert={(alertId, snoozeSecs) => void handleDismissAlert(alertId, snoozeSecs)}
              onSearchMemory={handleSearchMemory}
              onClearMemorySearch={clearSearch}
            />
          )}
        </aside>
      </div>

      <DispatchMissionModal
        open={dispatchOpen}
        onOpenChange={setDispatchOpen}
        assistants={dispatchAssistants}
        projectRepos={projectRepos}
        defaultLeadId={activeLiveAssistantId ?? assistants[0]?.id ?? 'assistant-default'}
        defaultCallerTier={activeLiveAssistantId ? 'assistant' : 'chief'}
        templates={templates}
        poolHint={poolHint}
        submitting={busyAction === 'dispatch'}
        onSubmit={handleDispatchSubmit}
      />
    </div>
  );
};

export default SuperAgentScene;
