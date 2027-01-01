/**
 * BackgroundWorkerBar — the bottom-left live strip of M8 background workers.
 *
 * Collapsed: a pill summarizing active worker count with a pulsing flint-amber
 * dot while any worker is working. Expanded: a popover listing each worker's
 * title, engine, branch/worktree, status badge, last report, a targeted
 * "mid-flight instruction" input (steer) and a stop button.
 *
 * Anchored at the bottom of the left navigation panel, above the persistent
 * footer. Renders nothing when no background worker exists.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties } from 'react';
import { useI18n } from '@/infrastructure/i18n';
import { ChevronDown, ChevronUp, Cpu, GitBranch, Square } from 'lucide-react';
import { Button, Icon, IconButton, OverflowText, Tooltip, createOverlayPortal, subscribeOverlayInteraction } from '@openbitfun/ui';
import { projectBackgroundWorkers, selectActiveWorkers, useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import type { BackgroundWorkerRow, BackgroundWorkerRowStatus } from '@/core/orchestration/types';
import { useSuperAgentStore } from '@/core/super-agent/useSuperAgentStore';
import { openBackgroundWorkerSession } from '@/flow_chat/services/openBackgroundWorkerSession';
import { getActiveSurfaceScope, isSurfaceChangedError, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { notificationService } from '@/shared/notification-system';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import OrchestrationLoadError from '@/app/scenes/session/items/OrchestrationLoadError';
import './BackgroundWorkerBar.scss';

const WORKER_STATUS_TONE: Record<BackgroundWorkerRowStatus, string> = {
  queued: 'neutral',
  starting: 'info',
  working: 'working',
  waiting: 'attention',
  ready_for_approval: 'attention',
  completed: 'success',
  merged: 'success',
  failed: 'danger',
  interrupted: 'attention',
  stopped: 'neutral',
  cancelled: 'neutral',
};

function WorkerStatusBadge({ status }: { status: BackgroundWorkerRowStatus }) {
  const { t } = useI18n('components');
  let label: string;
  switch (status) {
    case 'queued': label = t('workerBar.status.queued'); break;
    case 'starting': label = t('workerBar.status.starting'); break;
    case 'working': label = t('workerBar.status.working'); break;
    case 'waiting': label = t('workerBar.status.waiting'); break;
    case 'ready_for_approval': label = t('workerBar.status.ready_for_approval'); break;
    case 'completed': label = t('workerBar.status.completed'); break;
    case 'merged': label = t('workerBar.status.merged'); break;
    case 'failed': label = t('workerBar.status.failed'); break;
    case 'interrupted': label = t('workerBar.status.interrupted'); break;
    case 'stopped': label = t('workerBar.status.stopped'); break;
    case 'cancelled': label = t('workerBar.status.cancelled'); break;
  }
  return (
    <span
      className={`openbitfun-worker-bar__badge is-${WORKER_STATUS_TONE[status]}`}
      data-openbitfun-component="background-worker-bar"
      data-openbitfun-part="statusBadge"
      data-openbitfun-state={status}
      data-testid="worker-status-badge"
    >
      {label}
    </span>
  );
}

function WorkerRow({ worker, onSessionOpened }: { worker: BackgroundWorkerRow; onSessionOpened: () => void }) {
  const { t } = useI18n('components');
  const steerWorker = useOrchestrationStore(state => state.steerWorker);
  const stopWorker = useOrchestrationStore(state => state.stopWorker);
  const [steerText, setSteerText] = useState('');
  const [steering, setSteering] = useState(false);
  const { id, sessionId, workspaceId } = worker;

  const submitSteer = async () => {
    const content = steerText.trim();
    if (!content || !worker.canSteer || steering) return;
    const scope = getActiveSurfaceScope();
    setSteering(true);
    try {
      const accepted = await steerWorker(id, content);
      if (!scope.isCurrent()) return;
      if (accepted) setSteerText(current => current === steerText ? '' : current);
      else notificationService.error(t('workerBar.steerFailed'));
    } catch (error) {
      if (scope.isCurrent() && !isSurfaceChangedError(error)) notificationService.error(t('workerBar.steerFailed'));
    } finally {
      if (scope.isCurrent()) setSteering(false);
    }
  };

  const stop = async () => {
    const scope = getActiveSurfaceScope();
    try {
      if (!await stopWorker(id) && scope.isCurrent()) notificationService.error(t('workerBar.stopFailed'));
    } catch (error) {
      if (scope.isCurrent() && !isSurfaceChangedError(error)) notificationService.error(t('workerBar.stopFailed'));
    }
  };

  const openSession = async () => {
    if (!sessionId) return;
    const scope = getActiveSurfaceScope();
    try {
      await openBackgroundWorkerSession(sessionId, workspaceId);
      if (scope.isCurrent()) onSessionOpened();
    } catch (error) {
      if (scope.isCurrent() && !isSurfaceChangedError(error)) notificationService.error(t('workerBar.openSessionFailed'));
    }
  };

  return (
    <li
      className="openbitfun-worker-bar__worker"
      data-openbitfun-component="background-worker-bar"
      data-openbitfun-part="workerRow"
      data-testid="background-worker-row"
    >
      <div className="openbitfun-worker-bar__worker-head">
        <OverflowText className="openbitfun-worker-bar__worker-title">{worker.title}</OverflowText>
        <WorkerStatusBadge status={worker.status} />
      </div>
      <div className="openbitfun-worker-bar__worker-meta">
        {worker.engine && (
          <span className="openbitfun-worker-bar__worker-meta-item" title={worker.engine}>
            <Cpu size={11} aria-hidden="true" />
            <OverflowText>{worker.engine}</OverflowText>
          </span>
        )}
        {worker.branch && (
          <span className="openbitfun-worker-bar__worker-meta-item" title={worker.worktreePath ?? worker.branch}>
            <GitBranch size={11} aria-hidden="true" />
            <OverflowText>{worker.branch}</OverflowText>
          </span>
        )}
      </div>
      {worker.lastReport && (
        <OverflowText className="openbitfun-worker-bar__worker-report" title={worker.lastReport}>
          {worker.lastReport}
        </OverflowText>
      )}
      {(worker.canSteer || worker.canStop || sessionId) && (
        <div className="openbitfun-worker-bar__worker-actions">
          {worker.canSteer && (
            <>
              <input
                type="text"
                className="openbitfun-worker-bar__steer-input"
                data-openbitfun-component="background-worker-bar"
                data-openbitfun-part="steerInput"
                data-testid="worker-steer-input"
                value={steerText}
                placeholder={t('workerBar.steerPlaceholder')}
                aria-label={t('workerBar.steerPlaceholder')}
                onChange={event => setSteerText(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') void submitSteer();
                }}
              />
              <Button size="xs" variant="outline" onClick={() => void submitSteer()} disabled={steering || !steerText.trim()}>
                {t('workerBar.steer')}
              </Button>
            </>
          )}
          {worker.canStop && (
            <Tooltip content={t('workerBar.stop')}>
              <IconButton
                size="xs"
                variant="quiet"
                aria-label={t('workerBar.stop')}
                data-testid="worker-stop-btn"
                icon={<Icon glyph={Square} size="xs" />}
                onClick={() => void stop()}
              />
            </Tooltip>
          )}
          {sessionId && (
            <Button size="xs" variant="outline" onClick={() => void openSession()} data-testid="worker-open-session">
              {t('workerBar.openSession')}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Bottom-left live worker strip. Collapsed pill with active count and a
 * pulsing dot while any worker is working; expandable popover for details.
 */
export default function BackgroundWorkerBar(): JSX.Element | null {
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  return <SurfaceWorkerBar key={scope.epoch} />;
}

function SurfaceWorkerBar(): JSX.Element | null {
  const { t } = useI18n('components');
  const liveWorkers = useOrchestrationStore(state => state.workers);
  const workersLoadError = useOrchestrationStore(state => state.workersLoadError);
  const loadWorkers = useOrchestrationStore(state => state.loadWorkers);
  const overview = useSuperAgentStore(state => state.overview);
  const ensureSubscribed = useSuperAgentStore(state => state.ensureSubscribed);
  const workers = useMemo(
    () => projectBackgroundWorkers(liveWorkers, overview?.workers, overview?.delegations),
    [liveWorkers, overview?.workers, overview?.delegations],
  );
  const [expanded, setExpanded] = useState(false);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | undefined>(undefined);
  const pillRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!expanded) return;
    const updatePosition = () => {
      const rect = pillRef.current?.getBoundingClientRect();
      if (!rect) return;
      const left = Math.max(8, rect.left);
      const bottom = Math.max(12, window.innerHeight - rect.top + 8);
      const width = Math.min(360, Math.max(280, window.innerWidth - left - 16));
      const maxHeight = Math.min(380, Math.max(180, rect.top - 24));
      setPopoverStyle({ left, bottom, width, maxHeight });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [expanded]);

  useEffect(() => {
    void loadWorkers();
  }, [loadWorkers]);
  useEffect(() => ensureSubscribed(), [ensureSubscribed]);

  const activeWorkers = selectActiveWorkers(workers);
  const anyWorking = workers.some(worker => worker.status === 'working' || worker.status === 'starting');
  const needsAttention = activeWorkers.some(worker => worker.status === 'waiting');
  const state = needsAttention ? 'attention' : anyWorking ? 'working' : 'idle';

  // Dismiss the popover on outside interaction.
  useEffect(() => {
    if (!expanded) return;
    const onPointerDown = (event: PointerEvent) => {
      if (pillRef.current?.contains(event.target as Node)) return;
      if (popoverRef.current?.contains(event.target as Node)) return;
      setExpanded(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
      setExpanded(false);
      pillRef.current?.focus();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    const removeOverlayKeyDown = subscribeOverlayInteraction(popoverRef, 'keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      removeOverlayKeyDown();
    };
  }, [expanded]);

  if (workers.length === 0) {
    if (!workersLoadError) return null;
    return (
      <div
        className="openbitfun-worker-bar"
        data-openbitfun-component="background-worker-bar"
        data-openbitfun-part="root"
        data-openbitfun-state="error"
        data-testid="background-worker-bar"
      >
        <OrchestrationLoadError
          label={t('workerBar.loadFailed')}
          retryLabel={t('workerBar.retry')}
          onRetry={() => void loadWorkers()}
          testId="background-worker-load-error"
          className="openbitfun-worker-bar__load-error"
        />
      </div>
    );
  }

  return (
    <div
      className="openbitfun-worker-bar"
      data-openbitfun-component="background-worker-bar"
      data-openbitfun-part="root"
      data-openbitfun-state={state}
      data-testid="background-worker-bar"
    >
      <button
        type="button"
        ref={pillRef}
        className={`openbitfun-worker-bar__pill${expanded ? ' is-expanded' : ''}`}
        data-openbitfun-component="background-worker-bar"
        data-openbitfun-part="pill"
        aria-expanded={expanded}
        aria-haspopup="dialog"
        data-testid="background-worker-pill"
        onClick={() => setExpanded(open => !open)}
      >
        <span className="openbitfun-worker-bar__pulse" aria-hidden="true" />
        <span className="openbitfun-worker-bar__count">{activeWorkers.length}</span>
        <OverflowText className="openbitfun-worker-bar__label">
          {t('workerBar.activeCount', { count: activeWorkers.length })}
        </OverflowText>
        <Icon glyph={expanded ? ChevronDown : ChevronUp} size="xs" aria-hidden="true" />
      </button>

      {expanded && createOverlayPortal(
        <div
          ref={popoverRef}
          className="openbitfun-worker-bar__popover"
          style={popoverStyle}
          role="dialog"
          aria-label={t('workerBar.title')}
          data-openbitfun-component="background-worker-bar"
          data-openbitfun-part="popover"
          data-testid="background-worker-popover"
        >
          <div className="openbitfun-worker-bar__popover-head">
            <span>{t('workerBar.title')}</span>
            <span className="openbitfun-worker-bar__popover-count">
              {t('workerBar.activeCount', { count: activeWorkers.length })}
            </span>
          </div>
          <ul className="openbitfun-worker-bar__workers">
            {workers.map(worker => <WorkerRow key={worker.id} worker={worker} onSessionOpened={() => setExpanded(false)} />)}
          </ul>
        </div>,
        getAppearanceOverlayHost(),
      )}
    </div>
  );
}
