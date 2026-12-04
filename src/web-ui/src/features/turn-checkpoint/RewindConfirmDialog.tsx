import React, { useEffect, useState } from 'react';
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogHeading,
  DialogTitle,
  Radio,
} from '@openbitfun/ui';
import { RotateCcw, ShieldCheck } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import type {
  RewindWorkspaceScope,
  TurnCheckpointSummary,
} from './types';
import './RewindConfirmDialog.scss';

export interface RewindConfirmDialogProps {
  open: boolean;
  turnOrdinal: number;
  turnsToRemove: number;
  checkpoint?: TurnCheckpointSummary;
  conversationScopeSupported: boolean;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (scope: RewindWorkspaceScope) => void;
}

/**
 * macOS-style confirmation sheet. The destructive boundary is stated in plain
 * language before the scope choice: the target turn and everything after it are
 * removed, and its prompt comes back to the composer when the host can supply it.
 * Conversation-only scope is offered only when the host advertises it.
 */
export const RewindConfirmDialog: React.FC<RewindConfirmDialogProps> = ({
  open,
  turnOrdinal,
  turnsToRemove,
  checkpoint,
  conversationScopeSupported,
  busy,
  error,
  onClose,
  onConfirm,
}) => {
  const { t } = useI18n('flow-chat');
  const [scope, setScope] = useState<RewindWorkspaceScope>('conversationAndWorkspace');

  useEffect(() => {
    if (open) setScope('conversationAndWorkspace');
  }, [open]);

  const quality = checkpoint?.quality ?? 'unavailable';
  const qualityLabel = quality === 'exact'
    ? t('turnCheckpoint.qualityExact')
    : quality === 'trackedOnly'
      ? t('turnCheckpoint.qualityTrackedOnly')
      : t('turnCheckpoint.qualityUnavailable');

  return (
    <Dialog
      open={open}
      onOpenChange={nextOpen => {
        if (!nextOpen) onClose();
      }}
      size="sm"
      closeOnPointerOutside={!busy}
      closeOnEscape={!busy}
      className="turn-rewind-dialog"
    >
      <DialogHeader>
        <DialogHeading>
          <DialogTitle>{t('turnCheckpoint.dialogTitle')}</DialogTitle>
          <DialogDescription>
            {t('turnCheckpoint.dialogSubtitle', {
              count: turnsToRemove,
              turn: turnOrdinal,
            })}
          </DialogDescription>
        </DialogHeading>
        <DialogClose aria-label={t('turnCheckpoint.cancel')} disabled={busy} />
      </DialogHeader>

      <DialogBody className="turn-rewind-dialog__body">
        <div
          className="turn-rewind-dialog__content"
          data-openbitfun-component="turn-rewind-dialog"
          data-openbitfun-part="root"
        >
        <div className="turn-rewind-dialog__boundary" data-openbitfun-component="turn-rewind-dialog" data-openbitfun-part="boundary">
          <RotateCcw size={15} aria-hidden="true" />
          <div className="turn-rewind-dialog__boundary-copy">
            <span className="turn-rewind-dialog__boundary-title">
              {t('turnCheckpoint.boundaryTitle', {
                turn: turnOrdinal,
                count: turnsToRemove,
              })}
            </span>
            <span className="turn-rewind-dialog__boundary-detail">
              {t('turnCheckpoint.boundaryDetail')}
            </span>
          </div>
        </div>

        <div className="turn-rewind-dialog__section" role="radiogroup" aria-label={t('turnCheckpoint.scopeLabel')} data-openbitfun-component="turn-rewind-dialog" data-openbitfun-part="scope">
          <span className="turn-rewind-dialog__section-label">{t('turnCheckpoint.scopeLabel')}</span>
          <Radio
            name="turn-rewind-scope"
            value="conversationAndWorkspace"
            checked={scope === 'conversationAndWorkspace'}
            disabled={busy}
            onCheckedChange={checked => {
              if (checked) setScope('conversationAndWorkspace');
            }}
            label={t('turnCheckpoint.scopeConversationAndWorkspace')}
            description={t('turnCheckpoint.scopeConversationAndWorkspaceHint')}
          />
          <Radio
            name="turn-rewind-scope"
            value="conversation"
            checked={scope === 'conversation'}
            disabled={busy || !conversationScopeSupported}
            onCheckedChange={checked => {
              if (checked) setScope('conversation');
            }}
            label={t('turnCheckpoint.scopeConversationOnly')}
            description={conversationScopeSupported
              ? t('turnCheckpoint.scopeConversationOnlyHint')
              : t('turnCheckpoint.scopeConversationOnlyUnsupported')}
          />
        </div>

        <div className="turn-rewind-dialog__checkpoint" data-quality={quality} data-openbitfun-component="turn-rewind-dialog" data-openbitfun-part="checkpoint">
          <span className="turn-rewind-dialog__checkpoint-dot" aria-hidden="true" />
          <span className="turn-rewind-dialog__checkpoint-copy">
            <span className="turn-rewind-dialog__checkpoint-label">{t('turnCheckpoint.checkpointLabel')}</span>
            <span className="turn-rewind-dialog__checkpoint-value">{qualityLabel}</span>
          </span>
        </div>

        <div className="turn-rewind-dialog__safety">
          <ShieldCheck size={15} aria-hidden="true" />
          <p className="turn-rewind-dialog__safety-copy">
            <span className="turn-rewind-dialog__safety-title">{t('turnCheckpoint.safetyTitle')}</span>
            {t('turnCheckpoint.safetyBody')}
          </p>
        </div>

        {error && (
          <p className="turn-rewind-dialog__error" role="alert">
            {error}
          </p>
        )}
        </div>
      </DialogBody>

      <DialogFooter>
        <Button variant="fill" onClick={onClose} disabled={busy}>
          {t('turnCheckpoint.cancel')}
        </Button>
        <Button
          variant="outline"
          tone="danger"
          onClick={() => onConfirm(scope)}
          loading={busy}
          disabled={busy || (scope === 'conversation' && !conversationScopeSupported)}
        >
          {t('turnCheckpoint.confirm')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
};

RewindConfirmDialog.displayName = 'RewindConfirmDialog';
