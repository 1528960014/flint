/**
 * Run history for one event automation.
 *
 * The host stores at most `limit` recent runs; this dialog shows the returned
 * slice without pretending it is complete history. Raw event payloads are not
 * rendered — they can contain webhook secrets and would leak into screenshots.
 */

import { Button, Dialog, DialogBody, DialogClose, DialogHeader } from '@openbitfun/ui';
import React from 'react';

import { useI18n } from '@/infrastructure/i18n';
import type { AutomationRun, AutomationView } from '../automationsApi';

export interface AutomationRunsDialogProps {
  automation: AutomationView | null;
  runs: AutomationRun[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onClose: () => void;
}

const AutomationRunsDialog: React.FC<AutomationRunsDialogProps> = ({
  automation,
  runs,
  loading,
  error,
  onRetry,
  onClose,
}) => {
  const { t, formatDate, formatNumber } = useI18n(['scenes/todos', 'common', 'shared']);

  if (!automation) return null;

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      size="lg"
      aria-label={t('eventAutomations.runsDialog.aria', { name: automation.name })}
      data-testid="automation-runs-dialog"
    >
      <DialogHeader className="flint-automation-runs__head">
        <h2 className="flint-automation-runs__title">
          {t('eventAutomations.runsDialog.title', { name: automation.name })}
        </h2>
        <DialogClose />
      </DialogHeader>
      <DialogBody className="flint-automation-runs">
        {loading ? (
          <p className="flint-automation-runs__empty" data-testid="automation-runs-loading">
            {t('eventAutomations.runsDialog.loading')}
          </p>
        ) : error ? (
          <div className="flint-automation-runs__error" data-testid="automation-runs-error">
            <p>{t('eventAutomations.runsDialog.error', { error })}</p>
            <Button type="button" size="sm" variant="outline" onClick={onRetry}>
              {t('eventAutomations.runsDialog.retry')}
            </Button>
          </div>
        ) : runs.length === 0 ? (
          <p className="flint-automation-runs__empty" data-testid="automation-runs-empty">
            {t('eventAutomations.runsDialog.empty')}
          </p>
        ) : (
          <ul className="flint-automation-runs__list" data-testid="automation-runs-list">
            {runs.map((run) => {
              const durationMs = Math.max(0, run.finishedAtMs - run.startedAtMs);
              const durationLabel = durationMs < 1000
                ? t('eventAutomations.runsDialog.durationMs', {
                  value: formatNumber(durationMs),
                })
                : t('eventAutomations.runsDialog.durationSeconds', {
                  value: formatNumber(durationMs / 1000, { maximumFractionDigits: 1 }),
                });
              return (
                <li
                  key={run.id}
                  className="flint-automation-runs__item"
                  data-status={run.status}
                  data-testid="automation-run"
                >
                  <span className="flint-automation-runs__status">
                    {run.status === 'succeeded'
                      ? t('eventAutomations.runsDialog.status.succeeded')
                      : t('eventAutomations.runsDialog.status.failed')}
                  </span>
                  <span className="flint-automation-runs__kind">
                    {run.triggerKind === 'webhook'
                      ? t('eventAutomations.runsDialog.trigger.webhook')
                      : run.triggerKind === 'github'
                        ? t('eventAutomations.runsDialog.trigger.github')
                        : run.triggerKind === 'wait'
                          ? t('eventAutomations.runsDialog.trigger.wait')
                          : run.triggerKind === 'schedule'
                            ? t('eventAutomations.runsDialog.trigger.schedule')
                            : t('eventAutomations.runsDialog.trigger.unknown')}
                  </span>
                  <span className="flint-automation-runs__time">
                    {formatDate(run.startedAtMs, {
                      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
                    })}
                  </span>
                  <span className="flint-automation-runs__duration">{durationLabel}</span>
                  {run.detail ? (
                    <span className="flint-automation-runs__detail">{run.detail}</span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </DialogBody>
    </Dialog>
  );
};

export default AutomationRunsDialog;
