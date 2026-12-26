import React, { useState } from 'react';
import {
  Button, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogHeading,
  DialogTitle, Input, Select, Textarea,
} from '@openbitfun/ui';
import type { RedoMissionRequest, SendBackMissionRequest } from '@/core/super-agent';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';

export type MissionReasonAction = { kind: 'redo' | 'send-back'; missionId: string };

interface MissionReasonDialogProps {
  action: MissionReasonAction;
  busyAction: string | null;
  onClose: () => void;
  onRedoMission?: (request: RedoMissionRequest) => Promise<unknown>;
  onSendBackMission?: (request: SendBackMissionRequest) => Promise<unknown>;
}

export function MissionReasonDialog({
  action, busyAction, onClose, onRedoMission, onSendBackMission,
}: MissionReasonDialogProps) {
  const { t } = useI18n('scenes/profile');
  const [reason, setReason] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const { kind, missionId } = action;
  const redo = kind === 'redo';
  const busy = submitting || busyAction === `${kind}:${missionId}`;
  const disabled = busy || !reason.trim() || !(redo ? onRedoMission : onSendBackMission);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (disabled) return;
    setSubmitting(true);
    try {
      if (redo) {
        await onRedoMission!({
          missionId, discardReason: reason.trim(), overrideModelId: model.trim() || null,
          overrideReasoningEffort: effort || null, resetVerifyRounds: true,
        });
      } else {
        await onSendBackMission!({ missionId, reason: reason.trim() });
      }
      onClose();
    } catch {
      // The scene reports the RPC failure. Keep the input available for retry.
      setSubmitting(false);
    }
  }

  return (
    <Dialog open size="sm" onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogHeader separator>
        <DialogHeading>
          <DialogTitle>{redo ? t('superAgent.wave1.redoTitle') : t('superAgent.wave1.sendBack')}</DialogTitle>
        </DialogHeading>
        <DialogClose aria-label={t('common:actions.close')} />
      </DialogHeader>
      <form onSubmit={submit} data-testid={redo ? 'sa-mission-redo-modal' : 'sa-mc-send-back-form'}>
        <DialogBody inset="none">
          <div className="sa2-modal-form">
            <label className="sa2-field">
              <span className="sa2-field__label">
                {redo ? t('superAgent.wave1.discardReason') : t('superAgent.wave1.sendBackReason')}
              </span>
              <Textarea
                rows={3} required value={reason} onValueChange={setReason}
                placeholder={redo ? t('superAgent.wave1.discardHint') : t('superAgent.wave1.sendBackHint')}
                data-testid={redo ? 'sa-mission-redo-reason' : 'sa-mc-send-back-reason'}
              />
            </label>
            {redo && (
              <>
                <label className="sa2-field">
                  <span className="sa2-field__label">{t('superAgent.wave1.model')}</span>
                  <Input size="sm" value={model} onChange={(event) => setModel(event.target.value)}
                    placeholder={t('superAgent.wave1.modelHint')} data-testid="sa-mission-redo-model" />
                </label>
                <label className="sa2-field">
                  <span className="sa2-field__label">{t('superAgent.wave1.effort')}</span>
                  <Select
                    size="sm" width="full" aria-label={t('superAgent.wave1.effort')}
                    data-testid="sa-mission-redo-effort" value={effort}
                    options={[
                      { value: '', label: t('superAgent.wave1.defaultEffort') },
                      { value: 'low', label: t('superAgent.wave1.low') },
                      { value: 'medium', label: t('superAgent.wave1.medium') },
                      { value: 'high', label: t('superAgent.wave1.high') },
                      { value: 'xhigh', label: t('superAgent.wave1.extraHigh') },
                      { value: 'max', label: t('superAgent.wave1.max') },
                    ]}
                    onValueChange={(value) => setEffort(String(value))}
                  />
                </label>
              </>
            )}
          </div>
        </DialogBody>
        <DialogFooter separator>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button type="submit" variant="primary" size="sm" disabled={disabled}
            data-testid={redo ? 'sa-mission-redo-submit' : 'sa-mc-send-back-submit'}>
            {redo ? t('superAgent.wave1.confirmRedo') : t('superAgent.wave1.confirmSendBack')}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
