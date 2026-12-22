/**
 * CollabAutopilotBar — center-pane status strip above the timeline tabs.
 *
 * Left half: the room's Autopilot runtime state (running / paused-for-human /
 * stopped + hop counter) with start / pause / resume / stop controls. Right
 * half: the local managed worktree status (branch, dirty flag, ahead count)
 * and the "publish delivery card" button opening an in-place dialog bound to
 * `collab_publish_artifact`.
 */

import React, { useState } from 'react';
import { GitBranch, PackagePlus, Pause, Play, RotateCcw, Square } from 'lucide-react';
import { Button, Textarea, type SelectOption, Select } from '@openbitfun/ui';
import type { RoomAutopilotStateView, RoomAutopilotStatus, RoomWorktreeView } from './types';
import type { LocalWorkspaceChoice } from './CollabMountAgentPanel';

export type CollabAutopilotTranslate = (key: string, options?: Record<string, unknown>) => string;

export interface CollabAutopilotBarProps {
  autopilot: RoomAutopilotStateView | null;
  worktree: RoomWorktreeView | null;
  /** Optional full list returned by `collab_worktree_status` (array contract). */
  worktrees?: RoomWorktreeView[];
  workspaces: LocalWorkspaceChoice[];
  selectedWorkspaceId: string;
  busy: boolean;
  t: CollabAutopilotTranslate;
  onWorkspaceChange: (workspaceId: string) => void;
  onAutopilotControl: (action: 'start' | 'pause' | 'resume' | 'stop') => void;
  onPublishArtifact: (params: {
    summary: string;
    workspaceId?: string;
    autoCommit: boolean;
    pushBranch: boolean;
  }) => Promise<void>;
  /** Optional callback when user clicks the empty-worktree guide pill. */
  onGuideBindWorkspace?: () => void;
}

const STATUS_TONE: Record<RoomAutopilotStatus, string> = {
  idle: 'is-idle',
  running: 'is-running',
  paused_for_human: 'is-paused',
  completed: 'is-completed',
  stopped: 'is-stopped',
};

export const CollabAutopilotBar: React.FC<CollabAutopilotBarProps> = ({
  autopilot,
  worktree,
  worktrees,
  workspaces,
  selectedWorkspaceId,
  busy,
  t,
  onWorkspaceChange,
  onAutopilotControl,
  onPublishArtifact,
  onGuideBindWorkspace,
}) => {
  const [publishOpen, setPublishOpen] = useState(false);
  const [publishSummary, setPublishSummary] = useState('');
  const [autoCommit, setAutoCommit] = useState(true);
  const [pushBranch, setPushBranch] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState('');

  const status = autopilot?.status ?? 'idle';
  const showPublishDialog = publishOpen;

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    const summary = publishSummary.trim();
    if (!summary || publishing) return;
    setPublishing(true);
    setPublishError('');
    try {
      await onPublishArtifact({
        summary,
        workspaceId: selectedWorkspaceId || undefined,
        autoCommit,
        pushBranch,
      });
      setPublishOpen(false);
      setPublishSummary('');
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : t('collabRoom.autopilot.publishFailed'));
    } finally {
      setPublishing(false);
    }
  };

  const workspaceOptions: SelectOption[] = [
    { value: '__none__', label: t('collabRoom.mount.workspaceNone') },
    ...workspaces.map(ws => ({ value: ws.workspaceId, label: ws.displayName })),
  ];

  const effectiveWorktrees = worktrees && worktrees.length > 0 ? worktrees : worktree ? [worktree] : [];
  const primaryWorktree = worktree ?? effectiveWorktrees[0] ?? null;
  const extraWorktreeCount = Math.max(0, effectiveWorktrees.length - 1);
  const worktreeTooltip =
    effectiveWorktrees.length > 1
      ? effectiveWorktrees.map(wt => `${wt.branch}${wt.dirty ? ' *' : ''}`).join('\n')
      : undefined;

  return (
    <div className="collab-room__autopilot-bar" data-testid="collab-autopilot-bar">
      <div className="collab-room__autopilot-state">
        <span
          className={`collab-room__autopilot-pill ${STATUS_TONE[status]}`}
          data-testid="collab-autopilot-status"
        >
          {t(`collabRoom.autopilot.status.${status}`)}
        </span>
        {autopilot && (
          <span className="collab-room__autopilot-hops" data-testid="collab-autopilot-hops">
            {t('collabRoom.autopilot.hops', {
              hop: autopilot.currentHop,
              max: autopilot.maxHandoffHops,
            })}
          </span>
        )}
        {autopilot?.status === 'paused_for_human' && autopilot.pauseReason && (
          <span
            className="collab-room__autopilot-pause-reason"
            title={autopilot.pauseReason}
          >
            {autopilot.pauseReason}
          </span>
        )}
        <span className="collab-room__autopilot-actions">
          {status === 'idle' || status === 'stopped' || status === 'completed' ? (
            <Button
              size="sm"
              variant="quiet"
              disabled={busy}
              data-testid="collab-autopilot-start"
              onClick={() => onAutopilotControl('start')}
            >
              <Play size={12} aria-hidden="true" />
              <span>{t('collabRoom.autopilot.actions.start')}</span>
            </Button>
          ) : status === 'running' ? (
            <>
              <Button
                size="sm"
                variant="quiet"
                disabled={busy}
                data-testid="collab-autopilot-pause"
                onClick={() => onAutopilotControl('pause')}
              >
                <Pause size={12} aria-hidden="true" />
                <span>{t('collabRoom.autopilot.actions.pause')}</span>
              </Button>
              <Button
                size="sm"
                variant="quiet"
                disabled={busy}
                data-testid="collab-autopilot-stop"
                onClick={() => onAutopilotControl('stop')}
              >
                <Square size={12} aria-hidden="true" />
                <span>{t('collabRoom.autopilot.actions.stop')}</span>
              </Button>
            </>
          ) : (
            <>
              <Button
                size="sm"
                variant="quiet"
                disabled={busy}
                data-testid="collab-autopilot-resume"
                onClick={() => onAutopilotControl('resume')}
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>{t('collabRoom.autopilot.actions.resume')}</span>
              </Button>
              <Button
                size="sm"
                variant="quiet"
                disabled={busy}
                data-testid="collab-autopilot-stop"
                onClick={() => onAutopilotControl('stop')}
              >
                <Square size={12} aria-hidden="true" />
                <span>{t('collabRoom.autopilot.actions.stop')}</span>
              </Button>
            </>
          )}
        </span>
      </div>

      <div className="collab-room__autopilot-worktree">
        {workspaces.length > 0 && (
          <Select
            size="sm"
            value={selectedWorkspaceId || '__none__'}
            options={workspaceOptions}
            aria-label={t('collabRoom.mount.workspaceLabel')}
            data-testid="collab-bar-workspace-select"
            onValueChange={value => {
              const next = String(value);
              onWorkspaceChange(next === '__none__' ? '' : next);
            }}
          />
        )}
        {primaryWorktree ? (
          <span
            className="collab-room__worktree-chip"
            data-testid="collab-worktree-chip"
            title={worktreeTooltip}
          >
            <GitBranch size={11} aria-hidden="true" />
            <span className="collab-room__worktree-branch">{primaryWorktree.branch}</span>
            <span
              className={`collab-room__worktree-dirty ${primaryWorktree.dirty ? 'is-dirty' : 'is-clean'}`}
            >
              {primaryWorktree.dirty
                ? t('collabRoom.autopilot.worktreeDirty')
                : t('collabRoom.autopilot.worktreeClean')}
            </span>
            {typeof primaryWorktree.aheadCount === 'number' && primaryWorktree.aheadCount > 0 && (
              <span className="collab-room__worktree-ahead">
                {t('collabRoom.autopilot.ahead', { count: primaryWorktree.aheadCount })}
              </span>
            )}
            {extraWorktreeCount > 0 && (
              <span
                className="collab-room__worktree-count"
                data-testid="collab-worktree-extra-count"
              >
                {t('collabRoom.badges.moreCapabilities', { count: extraWorktreeCount })}
              </span>
            )}
          </span>
        ) : onGuideBindWorkspace ? (
          <button
            type="button"
            className="collab-room__worktree-chip collab-room__worktree-chip--none collab-room__worktree-chip--interactive"
            data-testid="collab-worktree-empty"
            onClick={onGuideBindWorkspace}
            title={t('collabRoom.autopilot.bindWorktreeHint')}
          >
            <GitBranch size={11} aria-hidden="true" />
            <span>{t('collabRoom.autopilot.noWorktree')}</span>
          </button>
        ) : (
          <span className="collab-room__worktree-chip collab-room__worktree-chip--none" data-testid="collab-worktree-empty">
            <GitBranch size={11} aria-hidden="true" />
            <span>{t('collabRoom.autopilot.noWorktree')}</span>
          </span>
        )}
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          data-testid="collab-publish-open"
          onClick={() => {
            setPublishError('');
            setPublishOpen(true);
          }}
        >
          <PackagePlus size={12} aria-hidden="true" />
          <span>{t('collabRoom.autopilot.publishAction')}</span>
        </Button>
      </div>

      {showPublishDialog && (
        <div className="collab-room__publish-dialog" data-testid="collab-publish-dialog">
          <form className="collab-room__publish-form" onSubmit={e => void handlePublish(e)}>
            <h4 className="collab-room__publish-title">{t('collabRoom.autopilot.publishTitle')}</h4>
            <Textarea
              value={publishSummary}
              onChange={e => setPublishSummary(e.target.value)}
              placeholder={t('collabRoom.autopilot.publishSummaryPlaceholder')}
              aria-label={t('collabRoom.autopilot.publishTitle')}
              rows={3}
              disabled={publishing}
              data-testid="collab-publish-summary"
            />
            <label className="collab-room__toggle-row">
              <input
                type="checkbox"
                checked={autoCommit}
                onChange={e => setAutoCommit(e.target.checked)}
                disabled={publishing}
              />
              <span>{t('collabRoom.autopilot.autoCommit')}</span>
            </label>
            <label className="collab-room__toggle-row">
              <input
                type="checkbox"
                checked={pushBranch}
                onChange={e => setPushBranch(e.target.checked)}
                disabled={publishing}
              />
              <span>{t('collabRoom.autopilot.pushBranch')}</span>
            </label>
            {publishError && (
              <p className="collab-room__field-hint collab-room__field-hint--warning" role="alert">
                {publishError}
              </p>
            )}
            <div className="collab-room__form-footer">
              <Button
                type="button"
                size="sm"
                variant="quiet"
                disabled={publishing}
                onClick={() => setPublishOpen(false)}
              >
                {t('collabRoom.actions.cancel')}
              </Button>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                disabled={publishing || !publishSummary.trim()}
                data-testid="collab-publish-submit"
              >
                {t('collabRoom.autopilot.publishSubmit')}
              </Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

export default CollabAutopilotBar;
