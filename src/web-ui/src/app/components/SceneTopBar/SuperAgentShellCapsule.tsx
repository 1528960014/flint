import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { hasOverlayLayers } from '@openbitfun/ui';
import { ArrowUpRight, Bell, Check, Inbox, Radar, X } from 'lucide-react';
import {
  useSuperAgentStore,
  type ApprovalItem,
  type DelegationRecord,
  type MissionRecord,
} from '@/core/super-agent';
import { useSceneStore } from '@/app/stores/sceneStore';
import { notificationService } from '@/shared/notification-system';
import { isSurfaceChangedError } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import './SuperAgentShellCapsule.scss';

const RECENT_DELIVERY_WINDOW_MS = 2 * 60 * 60 * 1000;

function isLiveDelegation(d: DelegationRecord): boolean {
  return d.status === 'queued' || d.status === 'starting' || d.status === 'running' || d.status === 'waiting';
}

function isLiveWorker(status: string): boolean {
  return status === 'queued' || status === 'starting' || status === 'running' || status === 'waiting';
}

function formatShortTime(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  return `${Math.floor(diffSec / 3600)} 小时前`;
}

export const SuperAgentShellCapsule: React.FC = () => {
  const overview = useSuperAgentStore((s) => s.overview);
  const busyAction = useSuperAgentStore((s) => s.busyAction);
  const ensureSubscribed = useSuperAgentStore((s) => s.ensureSubscribed);
  const resolveApprovals = useSuperAgentStore((s) => s.resolveApprovals);
  const dismissAlert = useSuperAgentStore((s) => s.dismissAlert);
  const openScene = useSceneStore((s) => s.openScene);
  const activeTabId = useSceneStore((s) => s.activeTabId);

  const [open, setOpen] = useState(false);
  const [seenDeliveryStamp, setSeenDeliveryStamp] = useState<number>(0);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isDesktopRuntime()) {
      return undefined;
    }
    return ensureSubscribed();
  }, [ensureSubscribed]);

  const profileNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of overview?.profiles ?? []) {
      map.set(p.assistantId, p.displayName || p.assistantId);
    }
    return map;
  }, [overview?.profiles]);

  const {
    runningCount,
    pendingApprovals,
    activeAlerts,
    recentDeliveries,
    activeTasks,
    latestDeliveryTs,
  } = useMemo(() => {
    const delegations = overview?.delegations ?? [];
    const workers = overview?.workers ?? [];
    const missions = overview?.missions ?? [];
    const missionMap = new Map<string, MissionRecord>(missions.map((m) => [m.id, m]));

    const liveDelegations = delegations.filter(isLiveDelegation);
    const liveWorkers = workers.filter((w) => !w.supersededBy && isLiveWorker(w.status));
    const pending = (overview?.pendingApprovals ?? []).filter(
      (a) => a.status === 'pending' || a.status === 'needs_review',
    );
    const alerts = (overview?.activeAlerts ?? []).filter((a) => a.status === 'active');

    const now = Date.now();
    const recent = delegations
      .filter((d) => {
        if (d.status !== 'completed' && d.status !== 'failed') return false;
        const ts = Date.parse(d.updatedAt);
        return !Number.isNaN(ts) && now - ts <= RECENT_DELIVERY_WINDOW_MS;
      })
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, 4)
      .map((d) => ({
        id: d.delegationId,
        missionId: d.missionId,
        title: d.title,
        assistant: profileNames.get(d.targetAssistantId) ?? d.targetAssistantId,
        status: d.status,
        summary:
          d.lastReport && d.lastReport !== 'Worker turn completed'
            ? d.lastReport
            : missionMap.get(d.missionId)?.summary || '已完成交付',
        updatedAt: d.updatedAt,
      }));

    const active = [
      ...liveDelegations.map((d) => ({
        id: d.delegationId,
        title: d.title,
        assistant: profileNames.get(d.targetAssistantId) ?? d.targetAssistantId,
        statusLabel: d.status === 'queued' ? '待接力' : d.status === 'waiting' ? '待确认' : '推进中',
      })),
      ...liveWorkers.map((w) => ({
        id: w.id,
        title: w.title,
        assistant: profileNames.get(w.leadAssistantId) ?? w.leadAssistantId,
        statusLabel: w.status === 'queued' ? '排队中' : w.status === 'waiting' ? '待确认' : '执行中',
      })),
    ].slice(0, 5);

    const latestTs = recent[0] ? Date.parse(recent[0].updatedAt) || 0 : 0;

    return {
      runningCount: liveDelegations.length + liveWorkers.length,
      pendingApprovals: pending,
      activeAlerts: alerts,
      recentDeliveries: recent,
      activeTasks: active,
      latestDeliveryTs: latestTs,
    };
  }, [overview, profileNames]);

  const hasUnreadDelivery = latestDeliveryTs > seenDeliveryStamp && recentDeliveries.length > 0;
  const shouldShow =
    open
    || runningCount > 0
    || pendingApprovals.length > 0
    || activeAlerts.length > 0
    || hasUnreadDelivery;

  const closeInbox = useCallback(() => {
    setSeenDeliveryStamp((seen) => Math.max(seen, latestDeliveryTs));
    setOpen(false);
  }, [latestDeliveryTs]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) {
        closeInbox();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || hasOverlayLayers(document)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
      closeInbox();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, closeInbox]);

  const handleToggle = useCallback(() => {
    if (open) closeInbox();
    else setOpen(true);
  }, [open, closeInbox]);

  const handleQuickApprove = useCallback(
    async (item: ApprovalItem, decision: 'approve' | 'reject') => {
      try {
        const res = await resolveApprovals({ approvalIds: [item.id], decision });
        if (res.failedCount > 0) {
          notificationService.error(res.results[0]?.message || '审批执行失败');
        } else {
          notificationService.success(decision === 'approve' ? '已同意并执行' : '已丢弃');
        }
      } catch (error) {
        if (!isSurfaceChangedError(error)) {
          notificationService.error(error instanceof Error ? error.message : '审批操作失败');
        }
      }
    },
    [resolveApprovals],
  );

  const handleOpenSuperAgent = useCallback(() => {
    closeInbox();
    openScene('super-agent');
  }, [closeInbox, openScene]);

  // Keep the global topbar completely clean when Super Agent is idle or already active.
  if (!shouldShow || activeTabId === 'super-agent') {
    return null;
  }

  const toneClass =
    pendingApprovals.length > 0
      ? 'is-warn'
      : runningCount > 0
        ? 'is-running'
        : activeAlerts.length > 0
          ? 'is-alert'
          : 'is-delivered';

  const summaryParts: string[] = [];
  if (runningCount > 0) summaryParts.push(`${runningCount} 进行中`);
  if (pendingApprovals.length > 0) summaryParts.push(`${pendingApprovals.length} 待拍板`);
  if (summaryParts.length === 0 && activeAlerts.length > 0) {
    summaryParts.push(`${activeAlerts.length} 提醒`);
  }
  if (summaryParts.length === 0 && hasUnreadDelivery) {
    summaryParts.push(`${recentDeliveries.length} 新交付`);
  }

  return (
    <div
      ref={rootRef}
      className="sa-shell-capsule-wrap"
      data-openbitfun-component="super-agent-shell-capsule"
      data-openbitfun-part="root"
      data-testid="sa-shell-capsule-wrap"
    >
      <button
        type="button"
        className={`sa-shell-capsule ${toneClass} ${open ? 'is-open' : ''}`}
        data-openbitfun-component="super-agent-shell-capsule"
        data-openbitfun-part="trigger"
        data-testid="sa-shell-capsule-btn"
        aria-expanded={open}
        aria-haspopup="dialog"
        title="Super Agent 全局调度与交付收件箱"
        onClick={handleToggle}
      >
        <span className="sa-shell-capsule__dot" aria-hidden="true" />
        <Inbox size={12} aria-hidden="true" />
        <span className="sa-shell-capsule__text">{summaryParts.join(' · ')}</span>
      </button>

      {open && (
        <div
          className="sa-shell-inbox"
          data-openbitfun-component="super-agent-shell-capsule"
          data-openbitfun-part="inbox"
          role="dialog"
          aria-label="Super Agent 交付收件箱"
          data-testid="sa-shell-inbox-popover"
        >
          <div
            className="sa-shell-inbox__head"
            data-openbitfun-component="super-agent-shell-capsule"
            data-openbitfun-part="header"
          >
            <div className="sa-shell-inbox__title">
              <Radar size={13} aria-hidden="true" />
              <span>Super Agent 调度收件箱</span>
            </div>
            <button
              type="button"
              className="sa-shell-inbox__open-btn"
              onClick={handleOpenSuperAgent}
            >
              <span>打开台面</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </button>
          </div>

          <div className="sa-shell-inbox__body" data-openbitfun-component="super-agent-shell-capsule" data-openbitfun-part="body">
            {pendingApprovals.length > 0 && (
              <div className="sa-shell-inbox__group">
                <div className="sa-shell-inbox__group-title">
                  待你拍板 ({pendingApprovals.length})
                </div>
                {pendingApprovals.slice(0, 3).map((item) => (
                  <div key={item.id} className="sa-shell-inbox__item sa-shell-inbox__item--warn">
                    <div className="sa-shell-inbox__item-top">
                      <span className="sa-shell-inbox__item-title">{item.title}</span>
                      <span className="sa-shell-inbox__item-meta">
                        {profileNames.get(item.leadAssistantId) ?? item.leadAssistantId}
                      </span>
                    </div>
                    {item.summary && (
                      <p className="sa-shell-inbox__item-desc">{item.summary}</p>
                    )}
                    {item.status === 'pending' && (
                      <div className="sa-shell-inbox__actions">
                        <button
                          type="button"
                          className="sa-shell-inbox__mini-btn"
                          disabled={busyAction === 'resolveApprovals'}
                          onClick={() => void handleQuickApprove(item, 'reject')}
                        >
                          <X size={11} />
                          <span>丢弃</span>
                        </button>
                        <button
                          type="button"
                          className="sa-shell-inbox__mini-btn sa-shell-inbox__mini-btn--primary"
                          disabled={busyAction === 'resolveApprovals'}
                          onClick={() => void handleQuickApprove(item, 'approve')}
                        >
                          <Check size={11} />
                          <span>{item.kind === 'merge_worktree' ? '同意合并' : '同意'}</span>
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {activeTasks.length > 0 && (
              <div className="sa-shell-inbox__group">
                <div className="sa-shell-inbox__group-title">
                  进行中 ({runningCount})
                </div>
                {activeTasks.map((task) => (
                  <button
                    key={task.id}
                    type="button"
                    className="sa-shell-inbox__row"
                    onClick={handleOpenSuperAgent}
                  >
                    <span className="sa-shell-inbox__row-main">
                      <span className="sa-shell-inbox__row-dot" />
                      <span className="sa-shell-inbox__row-title">{task.title}</span>
                    </span>
                    <span className="sa-shell-inbox__row-meta">
                      {task.assistant} · {task.statusLabel}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {recentDeliveries.length > 0 && (
              <div className="sa-shell-inbox__group">
                <div className="sa-shell-inbox__group-title">最近交付</div>
                {recentDeliveries.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="sa-shell-inbox__item sa-shell-inbox__item--clickable"
                    onClick={handleOpenSuperAgent}
                  >
                    <div className="sa-shell-inbox__item-top">
                      <span className="sa-shell-inbox__item-title">
                        {item.status === 'failed' ? '✗ ' : '✓ '}
                        {item.title}
                      </span>
                      <span className="sa-shell-inbox__item-meta">
                        {item.assistant} · {formatShortTime(item.updatedAt)}
                      </span>
                    </div>
                    <p className="sa-shell-inbox__item-desc">{item.summary}</p>
                  </button>
                ))}
              </div>
            )}

            {activeAlerts.length > 0 && (
              <div className="sa-shell-inbox__group">
                <div className="sa-shell-inbox__group-title">
                  <Bell size={11} aria-hidden="true" />
                  <span>主动预警 ({activeAlerts.length})</span>
                </div>
                {activeAlerts.slice(0, 3).map((alert) => (
                  <div key={alert.id} className="sa-shell-inbox__item">
                    <div className="sa-shell-inbox__item-top">
                      <span className="sa-shell-inbox__item-title">{alert.title}</span>
                      <button
                        type="button"
                        className="sa-shell-inbox__mini-btn"
                        onClick={() => void dismissAlert(alert.id)}
                      >
                        忽略
                      </button>
                    </div>
                    <p className="sa-shell-inbox__item-desc">{alert.summary}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default SuperAgentShellCapsule;
