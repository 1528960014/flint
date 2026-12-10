/**
 * BranchesView — Left: branch list (switch/create/delete). Right: commit history for selected branch.
 */

import { captureConfirmationAnchor, OverflowText, Button, Icon, IconButton, SearchField, Tooltip, ScrollArea } from '@openbitfun/ui';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { RotateCcw, FileText } from 'lucide-react';

import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import type { GitWorkspaceScope } from '@/infrastructure/api/service-api/GitAPI';
import { getActiveSurfaceScope, onSurfaceActivated, type SurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { gitService } from '@/tools/git/services';
import { useGitOperations, useGitState } from '@/tools/git/hooks';
import { useNotification } from '@/shared/notification-system';
import { CreateBranchDialog } from '@/tools/git/components/CreateBranchDialog';
import type { GitBranch as GitBranchType, GitFileChange } from '@/tools/git/types/repository';
import './BranchesView.scss';

interface BranchesViewProps {
  workspacePath?: string;
  workspaceId?: string;
}

// The host returns names relative to their namespace. A local branch can
// legitimately have the same short name as a remote-tracking branch.
function branchRef(branch: GitBranchType) {
  return `refs/${branch.remote ? 'remotes' : 'heads'}/${branch.name}`;
}

function readCommits(scope: GitWorkspaceScope, ref: string, maxCount: number) {
  const params = { ref, maxCount };
  return gitService.getCommits(scope, params);
}

// Tag results as well as ignoring late responses: a new selection must never
// paint the old list in the render before its fetch effect runs.
function useGitList<T>(read: (() => Promise<T[]>) | null, revision: number) {
  const [result, setResult] = useState<{ read: typeof read; revision: number; rows: T[] }>();
  useEffect(() => {
    if (!read) return;
    let active = true;
    const finish = (rows: T[]) => {
      if (active) setResult({ read, revision, rows });
    };
    void read().then(finish, () => finish([]));
    return () => { active = false; };
  }, [read, revision]);
  return result && result.read === read && result.revision === revision ? result.rows : null;
}

const BranchesView: React.FC<BranchesViewProps> = props => {
  const surface = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  return <WorkspaceBranches key={surface.key(surface.epoch, props.workspaceId, props.workspacePath)} {...props} surface={surface} />;
};

const WorkspaceBranches: React.FC<BranchesViewProps & { surface: SurfaceScope }> = ({ workspacePath, workspaceId, surface }) => {
  const { t } = useTranslation('panels/git');
  const { t: tComponents } = useI18n('components');
  const notification = useNotification();

  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const [branchSearchQuery, setBranchSearchQuery] = useState('');
  const [requestedRef, setRequestedRef] = useState<string | null>(null);
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [baseBranch, setBaseBranch] = useState('');

  const [commitSearchQuery, setCommitSearchQuery] = useState('');
  const [expandedCommits, setExpandedCommits] = useState<Set<string>>(new Set());
  const [isResetting, setIsResetting] = useState(false);
  const resetPending = useRef(false);

  const scope = useMemo(() => ({ workspaceId: workspaceId ?? '', repositoryPath: workspacePath }), [workspaceId, workspacePath]);
  const { isOperating, checkoutBranch, createBranch, deleteBranch } = useGitOperations({
    repositoryPath: scope,
    autoRefresh: false,
  });

  // Subscribe to the shared current branch. The list's "current" badge and
  // highlight are derived from this single value rather than from the per-item
  // flag returned by `git branch`, so a switch performed anywhere — including a
  // manual switch that writes the shared state directly — moves the marker here
  // without waiting for this view to re-read the repository.
  const { currentBranch: managerCurrentBranch } = useGitState({
    repositoryPath: scope,
    layers: ['basic'],
    isActive: !!workspacePath,
    refreshOnMount: true,
    refreshOnActive: true,
    participateInWindowFocusRefresh: true,
    debugSource: 'branches_view',
  });

  const readBranches = useCallback(() => gitService.getBranches(scope, true), [scope]);
  const branches = useGitList(workspacePath ? readBranches : null, revision);
  const effectiveCurrentBranch = managerCurrentBranch ?? branches?.find(b => !b.remote && b.current)?.name;
  const displayBranches = useMemo(() => {
    const localNames = new Set(branches?.filter(b => !b.remote).map(b => b.name));
    return (branches ?? []).map(branch => ({
      ...branch,
      ref: branchRef(branch),
      label: branch.remote && localNames.has(branch.name) ? branchRef(branch) : branch.name,
      current: !branch.remote && branch.name === effectiveCurrentBranch,
    }));
  }, [branches, effectiveCurrentBranch]);

  const selected = displayBranches.find(b => b.ref === requestedRef)
    ?? displayBranches.find(b => b.current) ?? displayBranches[0];
  const selectedRef = selected?.ref;
  const readHistory = useMemo(() => selectedRef ? () => readCommits(scope, selectedRef, 50) : null, [scope, selectedRef]);
  const history = useGitList(readHistory, revision);
  // Older hosts can silently ignore the ref and send HEAD. A changed branch
  // tip has the same symptom: never label those commits as the selected ref.
  const expectedTip = selected?.lastCommit;
  const historyMismatch = !!history?.length && !!expectedTip && /^[a-f\d]{7,64}$/i.test(expectedTip)
    && !history[0].hash.startsWith(expectedTip);
  const commits = useMemo(() => historyMismatch ? [] : history?.slice().reverse() ?? [], [history, historyMismatch]);

  // Invalidate outstanding confirmations even for A -> B -> A or unmount.
  const resetEpoch = useRef(0);
  useLayoutEffect(() => () => { resetEpoch.current += 1; }, [selectedRef, effectiveCurrentBranch, history, isOperating]);

  const filteredBranches = branchSearchQuery.trim()
    ? displayBranches.filter(b => (b.name ?? '').toLowerCase().includes(branchSearchQuery.toLowerCase()))
    : displayBranches;

  const filteredCommits = commitSearchQuery.trim()
    ? commits.filter(
        c =>
          (c.message ?? '').toLowerCase().includes(commitSearchQuery.toLowerCase()) ||
          ((c as any).author?.name ?? (c as any).author ?? '').toLowerCase().includes(commitSearchQuery.toLowerCase()) ||
          (c.hash ?? '').toLowerCase().includes(commitSearchQuery.toLowerCase())
      )
    : commits;

  const handleSwitchBranch = useCallback(
    async (branch: GitBranchType) => {
      // Select on intent, not on completion: a late checkout must not undo a
      // newer history selection.
      setRequestedRef(branchRef(branch));
      const result = await checkoutBranch(branch.remote ? branchRef(branch) : branch.name);
      if (result.success) {
        notification.success(t('quickSwitch.notifications.switchSuccess', { branch: branch.name }));
        refresh();
      } else notification.error(result.error || t('quickSwitch.errors.switchFailed'));
    },
    [checkoutBranch, notification, t, refresh]
  );

  const handleCreateFrom = useCallback((base: string) => {
    setBaseBranch(base);
    setShowCreateDialog(true);
  }, []);

  const handleCreateConfirm = useCallback(
    async (newName: string) => {
      const result = await createBranch(newName.trim(), baseBranch);
      if (result.success) {
        setShowCreateDialog(false);
        setBaseBranch('');
        refresh();
      }
    },
    [createBranch, baseBranch, refresh]
  );

  const handleDeleteBranch = useCallback(
    async (name: string, isCurrent: boolean) => {
      if (isCurrent) {
        notification.warning(t('notifications.cannotDeleteCurrentBranch'));
        return;
      }
      if (!confirm(t('confirm.deleteBranch', { branch: name }))) return;
      const result = await deleteBranch(name, false);
      if (result.success) {
        refresh();
        setRequestedRef(ref => ref === `refs/heads/${name}` ? null : ref);
      } else notification.error(result.error || 'Delete failed');
    },
    [deleteBranch, notification, t, refresh]
  );

  const toggleCommitExpand = useCallback((hash: string) => {
    setExpandedCommits(prev => {
      const next = new Set(prev);
      if (next.has(hash)) {
        next.delete(hash);
      } else {
        next.add(hash);
      }
      return next;
    });
  }, []);

  const handleCopyHash = useCallback(
    async (hash: string) => {
      try {
        await navigator.clipboard.writeText(hash);
        notification.success(t('branchHistory.copied') || 'Copied');
      } catch {
        notification.error('Copy failed');
      }
    },
    [notification, t]
  );

  const canReset = !!selected?.current && !!history?.length && !historyMismatch && !isOperating;
  const handleResetToCommit = async (hash: string, trigger: HTMLElement) => {
    if (!canReset || !selectedRef || !history?.some(c => c.hash === hash) || resetPending.current) return;
    const epoch = resetEpoch.current;
    const stillCurrent = () => epoch === resetEpoch.current && surface.isCurrent();
    if (!stillCurrent()) return;

    resetPending.current = true;
    setIsResetting(true);
    try {
      const confirmed = await confirmDanger(t('actions.resetToCommit'), t('confirm.resetOnBranch', { branch: selected.name, hash: hash.substring(0, 7) }), {
        anchor: captureConfirmationAnchor(trigger),
      });
      if (!confirmed || !stillCurrent()) return;

      // Reset mutates HEAD, not the browsed ref. The checkout or its tip can
      // change outside this view without the shared branch badge catching up.
      const local = (await gitService.getBranches(scope, false)).find(b => !b.remote && b.current);
      if (!stillCurrent()) return;
      const tip = local && branchRef(local) === selectedRef
        ? local.lastCommit ?? (await readCommits(scope, selectedRef, 1))[0]?.hash
        : null;
      if (!stillCurrent()) return;
      if (!tip || tip !== history[0].hash) {
        notification.warning(t('errors.checkoutChanged'));
        refresh();
        return;
      }

      const result = await gitService.resetToCommit(scope, hash, 'mixed');
      if (!stillCurrent()) return;
      if (result.success) {
        notification.success(t('notifications.resetSuccess', { hash: hash.substring(0, 7) }));
        refresh();
      } else notification.error(result.error || t('errors.resetCommitFailed'));
    } catch {
      if (stillCurrent()) notification.error(t('errors.resetCommitFailed'));
    } finally {
      resetPending.current = false;
      setIsResetting(false);
    }
  };

  if (!workspacePath) {
    return (
      <div data-openbitfun-component="branches-view" data-openbitfun-part="root" className="openbitfun-git-scene-branches">
        <div data-openbitfun-component="branches-view" data-openbitfun-part="placeholder" className="openbitfun-git-scene-branches__placeholder">
          <Icon name="git" size="lg" />
          <p>{t('tabs.branches')}</p>
          <p className="openbitfun-git-scene-branches__hint">Open a workspace to see branches.</p>
        </div>
      </div>
    );
  }

  return (
    <div data-openbitfun-component="branches-view" data-openbitfun-part="root" className="openbitfun-git-scene-branches">
      <div data-openbitfun-component="branches-view" data-openbitfun-part="left" className="openbitfun-git-scene-branches__left">
        <div data-openbitfun-component="branches-view" data-openbitfun-part="toolbar" className="openbitfun-git-scene-branches__toolbar">
          <div data-openbitfun-component="branches-view" data-openbitfun-part="search" className="openbitfun-git-scene-branches__toolbar-search">
            <SearchField
              size="sm"
              leadingIcon={<Icon name="search" size="sm" aria-hidden />}
              placeholder={t('search.branches')}
              aria-label={t('search.branches')}
              value={branchSearchQuery}
              onValueChange={setBranchSearchQuery}
              clearLabel={branchSearchQuery ? tComponents('search.clear') : undefined}
              onClear={branchSearchQuery ? () => setBranchSearchQuery('') : undefined}
            />
          </div>
          <div data-openbitfun-component="branches-view" data-openbitfun-part="actions" className="openbitfun-git-scene-branches__toolbar-actions">
            <Button
              size="sm"
              variant="primary"
              leadingIcon={<Icon name="plus" size="sm" />}
              disabled={isOperating || isResetting}
              onClick={() => handleCreateFrom(effectiveCurrentBranch ?? selected?.label ?? '')}
              title={t('dialog.createNewBranch.title')}
            >
              {t('dialog.createNewBranch.confirm')}
            </Button>
          </div>
        </div>
        <ScrollArea data-openbitfun-component="branches-view" data-openbitfun-part="list" className="openbitfun-git-scene-branches__list">
          {branches === null ? (
            <div data-openbitfun-component="branches-view" data-openbitfun-part="empty" className="openbitfun-git-scene-branches__empty">{t('common.loading')}</div>
          ) : filteredBranches.length === 0 ? (
            <div data-openbitfun-component="branches-view" data-openbitfun-part="empty" className="openbitfun-git-scene-branches__empty">
              {branchSearchQuery ? t('empty.noMatchingBranches') : t('empty.noBranches')}
            </div>
          ) : (
            filteredBranches.map((branch) => (
              <div data-overflow-trigger
                data-openbitfun-component="branches-view"
                data-openbitfun-part="branch"
                data-openbitfun-state={[
                  branch.current && 'current',
                  selectedRef === branch.ref && 'selected',
                ].filter(Boolean).join(' ') || undefined}
                key={branch.ref}
                className={`openbitfun-git-scene-branches__row ${branch.current ? 'openbitfun-git-scene-branches__row--current' : ''} ${selectedRef === branch.ref ? 'openbitfun-git-scene-branches__row--selected' : ''}`}
                onClick={() => setRequestedRef(branch.ref)}
              >
                <div data-openbitfun-component="branches-view" data-openbitfun-part="branchInfo" className="openbitfun-git-scene-branches__info">
                  <Icon name="git" size="sm" />
                  <OverflowText className="openbitfun-git-scene-branches__name">{branch.label}</OverflowText>
                  {branch.current && <span className="openbitfun-git-scene-branches__current-badge">{t('branch.current')}</span>}
                </div>
                <div data-openbitfun-component="branches-view" data-openbitfun-part="branchActions" className="openbitfun-git-scene-branches__actions" onClick={e => e.stopPropagation()}>
                  {!branch.current && (
                    <Tooltip content={t('actions.switchBranch')}>
                      <IconButton
                        aria-label={t('actions.switchBranch')}
                        size="sm"
                        onClick={() => handleSwitchBranch(branch)}
                        disabled={isOperating || isResetting}
                        icon={<Icon name="commit" size="sm" />}
                      />
                    </Tooltip>
                  )}
                  <Tooltip content={t('actions.createBranchFrom')}>
                    <IconButton
                      aria-label={t('actions.createBranchFrom')}
                      size="sm"
                      onClick={() => handleCreateFrom(branch.label)}
                      disabled={isOperating || isResetting}
                      icon={<Icon name="plus" size="sm" />}
                    />
                  </Tooltip>
                  {!branch.current && !branch.remote && (
                    <Tooltip content={t('actions.deleteBranch')}>
                      <IconButton
                        aria-label={t('actions.deleteBranch')}
                        size="sm"
                        onClick={() => handleDeleteBranch(branch.name, !!branch.current)}
                        disabled={isOperating || isResetting}
                        icon={<Icon name="delete" size="sm" />}
                      />
                    </Tooltip>
                  )}
                </div>
              </div>
            ))
          )}
        </ScrollArea>
      </div>

      <div data-openbitfun-component="branches-view" data-openbitfun-part="right" className="openbitfun-git-scene-branches__right">
        <div data-openbitfun-component="branches-view" data-openbitfun-part="historyToolbar" className="openbitfun-git-scene-branches__history-toolbar">
          <span data-openbitfun-component="branches-view" data-openbitfun-part="historyTitle" className="openbitfun-git-scene-branches__history-title">
            {selected ? t('tabs.branchCommitHistory', { branch: selected.label }) : t('tabs.commits')}
          </span>
          <SearchField
            size="sm"
            leadingIcon={<Icon name="search" size="sm" aria-hidden />}
            placeholder={t('search.commits')}
            aria-label={t('search.commits')}
            value={commitSearchQuery}
            onValueChange={setCommitSearchQuery}
            clearLabel={commitSearchQuery ? tComponents('search.clear') : undefined}
            onClear={commitSearchQuery ? () => setCommitSearchQuery('') : undefined}
          />
        </div>
        <ScrollArea data-openbitfun-component="branches-view" data-openbitfun-part="historyList" className="openbitfun-git-scene-branches__history-list">
          {!selected ? (
            <div data-openbitfun-component="branches-view" data-openbitfun-part="empty" className="openbitfun-git-scene-branches__empty">{t('empty.noCommits')}</div>
          ) : history === null ? (
            <div data-openbitfun-component="branches-view" data-openbitfun-part="empty" className="openbitfun-git-scene-branches__empty">{t('common.loading')}</div>
          ) : historyMismatch ? (
            <div role="alert" className="openbitfun-git-scene-branches__empty">
              {t('errors.historyRefMismatch')}
              <Button size="sm" variant="outline" onClick={refresh}>{t('common.refresh')}</Button>
            </div>
          ) : filteredCommits.length === 0 ? (
            <div data-openbitfun-component="branches-view" data-openbitfun-part="empty" className="openbitfun-git-scene-branches__empty">
              {commitSearchQuery ? t('empty.noMatchingCommits') : t('empty.noCommits')}
            </div>
          ) : (
            filteredCommits.map((commit, idx) => {
              const isExpanded = expandedCommits.has(commit.hash);
              const msg = commit.message ?? '';
              const summary = msg.split('\n')[0];
              const body = msg.split('\n').slice(1).join('\n').trim();
              const author = (commit as any).author?.name ?? (commit as any).author ?? t('common.unknown');
              const files = commit.files;
              return (
                <div data-openbitfun-component="branches-view" data-openbitfun-part="commit" data-openbitfun-state={isExpanded ? 'expanded' : undefined}
                  key={commit.hash ?? idx}
                  className={`openbitfun-git-scene-branches__commit ${isExpanded ? 'openbitfun-git-scene-branches__commit--expanded' : ''}`}
                >
                  <div data-overflow-trigger data-openbitfun-component="branches-view" data-openbitfun-part="commitHeader" className="openbitfun-git-scene-branches__commit-header" onClick={() => toggleCommitExpand(commit.hash)}>
                    <button type="button" className="openbitfun-git-scene-branches__expand">
                      {isExpanded ? <Icon name="chevron-down" size="xs" /> : <Icon name="chevron-right" size="xs" />}
                    </button>
                    <div data-openbitfun-component="branches-view" data-openbitfun-part="commitInfo" className="openbitfun-git-scene-branches__commit-info">
                      <div className="openbitfun-git-scene-branches__commit-message"><OverflowText>{summary}</OverflowText></div>
                      <div className="openbitfun-git-scene-branches__commit-meta">
                        {author} · {commit.hash?.substring(0, 7)}
                      </div>
                    </div>
                    <div data-openbitfun-component="branches-view" data-openbitfun-part="commitActions" className="openbitfun-git-scene-branches__commit-actions" onClick={e => e.stopPropagation()}>
                      <Tooltip content={t('actions.copyCommitHash')}>
                        <IconButton
                          aria-label={t('actions.copyCommitHash')}
                          size="sm"
                          onClick={() => handleCopyHash(commit.hash)}
                          icon={<Icon name="duplicate" size="sm" />}
                        />
                      </Tooltip>
                      <Tooltip content={t('actions.resetToCommit')}>
                        <IconButton
                          aria-label={t('actions.resetToCommit')}
                          size="sm"
                          onClick={event => handleResetToCommit(commit.hash, event.currentTarget)}
                          disabled={!canReset || isResetting}
                          icon={<RotateCcw size={14} />}
                        />
                      </Tooltip>
                    </div>
                  </div>
                  {isExpanded && (
                    <div data-openbitfun-component="branches-view" data-openbitfun-part="commitDetails" className="openbitfun-git-scene-branches__commit-detail">
                      {body && <pre className="openbitfun-git-scene-branches__commit-body">{body}</pre>}
                      {files && files.length > 0 && (
                        <div className="openbitfun-git-scene-branches__files">
                          <span>
                            <FileText size={12} /> {t('commit.changedFiles', { count: files.length })}
                          </span>
                          <ul>
                            {(files as GitFileChange[]).map((file, i) => (
                              <li key={i}>{file.path}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </ScrollArea>
      </div>

      <CreateBranchDialog
        isOpen={showCreateDialog}
        baseBranch={baseBranch}
        onConfirm={handleCreateConfirm}
        onCancel={() => {
          setShowCreateDialog(false);
          setBaseBranch('');
        }}
        isCreating={isOperating}
        existingBranches={displayBranches.map(b => b.name).filter((n): n is string => Boolean(n))}
      />
    </div>
  );
};

export default BranchesView;
