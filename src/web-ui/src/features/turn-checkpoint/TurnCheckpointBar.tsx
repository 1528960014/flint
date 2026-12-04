import React from 'react';
import { Icon, IconButton, Tooltip } from '@openbitfun/ui';
import { RotateCcw } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { ForkSessionButton } from '@/flow_chat/components/modern/ForkSessionButton';
import { RewindConfirmDialog } from './RewindConfirmDialog';
import {
  useTurnCheckpoint,
  type RewindBlockedReason,
} from './useTurnCheckpoint';
import type { TurnWorkspaceCheckpointQuality } from './types';
import './TurnCheckpointBar.scss';

export interface TurnCheckpointBarProps {
  sessionId?: string;
  turnId: string;
  enabled: boolean;
}

function blockedReasonLabel(
  reason: RewindBlockedReason,
  t: (key: string) => string,
): string {
  switch (reason) {
    case 'remote':
      return t('turnCheckpoint.blockedRemote');
    case 'dispatch':
      return t('turnCheckpoint.blockedDispatch');
    case 'externalFollow':
      return t('turnCheckpoint.blockedExternalFollow');
    case 'busy':
      return t('turnCheckpoint.blockedBusy');
    case 'sessionBusy':
      return t('turnCheckpoint.blockedSessionBusy');
    default:
      return t('turnCheckpoint.blockedUnavailable');
  }
}

function checkpointBadgeLabel(
  quality: TurnWorkspaceCheckpointQuality | undefined,
  t: (key: string) => string,
): string {
  switch (quality) {
    case 'exact':
      return t('turnCheckpoint.badgeExact');
    case 'trackedOnly':
      return t('turnCheckpoint.badgeTrackedOnly');
    case 'unavailable':
      return t('turnCheckpoint.badgeUnavailable');
    default:
      return t('turnCheckpoint.badgePending');
  }
}

/**
 * Turn footer affordance: a quiet checkpoint badge, rewind, and the existing
 * fork action. Fork is untouched so older peer hosts keep their fork path; the
 * badge and rewind report "unavailable" instead of pretending a checkpoint
 * exists when the host has no checkpoint IPC.
 */
export const TurnCheckpointBar: React.FC<TurnCheckpointBarProps> = ({
  sessionId,
  turnId,
  enabled,
}) => {
  const { t } = useI18n('flow-chat');
  const checkpoint = useTurnCheckpoint({ sessionId, turnId, enabled });

  if (!checkpoint.visible) {
    return null;
  }

  const badgeLabel = checkpointBadgeLabel(checkpoint.checkpoint?.quality, t);
  const rewindLabel = checkpoint.canRewind
    ? t('turnCheckpoint.rewind')
    : blockedReasonLabel(checkpoint.blockedReason ?? 'busy', t);
  const checkpointQuality = checkpoint.checkpoint?.quality;
  const appearanceState =
    checkpointQuality === 'exact'
      ? 'checkpointed'
      : checkpointQuality === 'trackedOnly'
        ? 'partial'
        : checkpointQuality === 'unavailable'
          ? 'unavailable'
          : undefined;

  return (
    <div
      className="turn-checkpoint-bar"
      data-openbitfun-component="turn-checkpoint-bar"
      data-openbitfun-part="root"
      data-openbitfun-state={appearanceState}
      data-checkpoint-state={checkpointQuality ?? 'pending'}
    >
      <Tooltip content={badgeLabel} placement="top">
        <span
          className="turn-checkpoint-bar__badge"
          data-openbitfun-component="turn-checkpoint-bar"
          data-quality={checkpoint.checkpoint?.quality ?? 'pending'}
          role="img"
          aria-label={badgeLabel}
          data-openbitfun-part="badge"
        >
          <span className="turn-checkpoint-bar__badge-dot" aria-hidden="true" />
        </span>
      </Tooltip>

      <Tooltip content={rewindLabel} placement="top">
        <IconButton
          className="model-round-item__action-btn turn-checkpoint-bar__rewind-btn"
          data-openbitfun-component="turn-checkpoint-bar"
          aria-label={rewindLabel}
          icon={<Icon glyph={RotateCcw} size="sm" />}
          disabled={!checkpoint.canRewind || checkpoint.busy}
          onClick={checkpoint.openDialog}
          data-openbitfun-part="rewind"
        />
      </Tooltip>

      <ForkSessionButton sessionId={sessionId} turnId={turnId} />

      <RewindConfirmDialog
        open={checkpoint.dialogOpen}
        turnOrdinal={checkpoint.turnOrdinal}
        turnsToRemove={checkpoint.turnsToRemove}
        checkpoint={checkpoint.checkpoint}
        conversationScopeSupported={checkpoint.conversationScopeSupported}
        busy={checkpoint.busy}
        error={checkpoint.error}
        onClose={checkpoint.closeDialog}
        onConfirm={scope => { void checkpoint.confirmRewind(scope); }}
      />
    </div>
  );
};

TurnCheckpointBar.displayName = 'TurnCheckpointBar';
