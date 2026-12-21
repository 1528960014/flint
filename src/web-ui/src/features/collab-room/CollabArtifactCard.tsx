/**
 * CollabArtifactCard — timeline card for `artifact.ref` delivery events.
 *
 * Renders the branch / short commit / diffStats / touched-file chips of a
 * published artifact, with "view diff" (lazy `collab_get_artifact_diff` fetch,
 * rendered as a collapsed unified diff) and "checkout into isolated worktree"
 * actions.
 */

import React, { useMemo, useState } from 'react';
import { Check, GitBranch, PackageOpen } from 'lucide-react';
import { Button } from '@openbitfun/ui';
import type { CollabArtifactDiffResponse } from './types';
import { shortCommitSha } from './collabPhase2Helpers';
import { CollabDiffViewer } from './CollabDiffViewer';

const COPIED_RESET_MS = 1600;

export interface CollabArtifactCardProps {
  /** Artifact card data parsed from the `artifact.ref` payload. */
  artifact: {
    branch: string | null;
    commitSha: string | null;
    diffStats: string | null;
    summary: string;
    relativePaths: string[];
    gitRemoteRef: string | null;
    senderAgentId: string | null;
  };
  /** The `artifact.ref` event id (used as the diff fetch key). */
  eventId: string;
  t: (key: string, options?: Record<string, unknown>) => string;
  /** Lazy diff fetch; omit when the API surface is unavailable. */
  onGetDiff?: (eventId: string) => Promise<CollabArtifactDiffResponse | null>;
  /** Checkout the artifact branch/commit into an isolated worktree. */
  onCheckout?: (eventId: string) => void;
  checkoutBusy?: boolean;
}

export const CollabArtifactCard: React.FC<CollabArtifactCardProps> = ({
  artifact,
  eventId,
  t,
  onGetDiff,
  onCheckout,
  checkoutBusy = false,
}) => {
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffState, setDiffState] = useState<{
    loading: boolean;
    response: CollabArtifactDiffResponse | null;
    error: string | null;
  }>({ loading: false, response: null, error: null });
  const [checkedOut, setCheckedOut] = useState(false);
  const checkoutTimer = React.useRef<number | null>(null);

  React.useEffect(() => () => {
    if (checkoutTimer.current !== null) window.clearTimeout(checkoutTimer.current);
  }, []);

  const commitShort = useMemo(() => shortCommitSha(artifact.commitSha), [artifact.commitSha]);

  const handleToggleDiff = async () => {
    const next = !diffOpen;
    setDiffOpen(next);
    if (!next || !onGetDiff || diffState.response || diffState.loading) return;
    setDiffState(prev => ({ ...prev, loading: true, error: null }));
    try {
      const response = await onGetDiff(eventId);
      setDiffState({ loading: false, response, error: response ? null : t('collabRoom.artifact.diffUnavailable') });
    } catch {
      setDiffState({ loading: false, response: null, error: t('collabRoom.artifact.diffUnavailable') });
    }
  };

  const handleCheckout = () => {
    if (!onCheckout || checkedOut) return;
    onCheckout(eventId);
    setCheckedOut(true);
    checkoutTimer.current = window.setTimeout(() => setCheckedOut(false), COPIED_RESET_MS);
  };

  return (
    <article
      className="collab-room__artifact-card"
      data-testid={`collab-artifact-card-${eventId}`}
      data-event-id={eventId}
    >
      <header className="collab-room__artifact-head">
        <span className="collab-room__artifact-glyph" aria-hidden="true">
          <PackageOpen size={13} />
        </span>
        <span className="collab-room__artifact-title">{t('collabRoom.artifact.title')}</span>
        {artifact.branch && (
          <span className="collab-room__artifact-branch">
            <GitBranch size={11} aria-hidden="true" />
            <span>{artifact.branch}</span>
          </span>
        )}
        {commitShort && (
          <code className="collab-room__artifact-sha" title={artifact.commitSha ?? undefined}>
            {commitShort}
          </code>
        )}
        {artifact.diffStats && (
          <span className="collab-room__artifact-diffstats">{artifact.diffStats}</span>
        )}
      </header>

      <p className="collab-room__artifact-summary">{artifact.summary}</p>

      {artifact.relativePaths.length > 0 && (
        <div className="collab-room__artifact-files" data-testid="collab-artifact-files">
          {artifact.relativePaths.slice(0, 12).map(path => (
            <code key={path} className="collab-room__artifact-file" title={path}>
              {path}
            </code>
          ))}
          {artifact.relativePaths.length > 12 && (
            <span className="collab-room__artifact-file-more">
              {t('collabRoom.artifact.moreFiles', { count: artifact.relativePaths.length - 12 })}
            </span>
          )}
        </div>
      )}

      <footer className="collab-room__artifact-actions">
        {onGetDiff && (
          <Button size="sm" variant="quiet" onClick={() => void handleToggleDiff()}>
            {diffOpen
              ? t('collabRoom.artifact.hideDiff')
              : t('collabRoom.artifact.viewDiff')}
          </Button>
        )}
        {onCheckout && (
          <Button
            size="sm"
            variant="secondary"
            disabled={checkoutBusy}
            data-testid={`collab-artifact-checkout-${eventId}`}
            onClick={handleCheckout}
          >
            {checkedOut ? (
              <>
                <Check size={12} aria-hidden="true" />
                <span>{t('collabRoom.artifact.checkoutQueued')}</span>
              </>
            ) : (
              <span>{t('collabRoom.artifact.checkout')}</span>
            )}
          </Button>
        )}
      </footer>

      {diffOpen && (
        <div className="collab-room__artifact-diff" data-testid="collab-artifact-diff">
          {diffState.loading && (
            <p className="collab-room__subhead">{t('collabRoom.artifact.diffLoading')}</p>
          )}
          {!diffState.loading && diffState.error && (
            <p className="collab-room__subhead" role="alert">{diffState.error}</p>
          )}
          {!diffState.loading && diffState.response && (
            <CollabDiffViewer
              diffText={diffState.response.diffText}
              files={diffState.response.files}
              t={t}
            />
          )}
        </div>
      )}
    </article>
  );
};

export default CollabArtifactCard;
