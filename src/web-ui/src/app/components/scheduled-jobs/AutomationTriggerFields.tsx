/**
 * Trigger mode + event configuration shared by both automation editors.
 *
 * Schedule triggers go through the cron service; event triggers go through the
 * persisted automations service. Both paths are live, so the event body is
 * editable without a warning banner.
 */

import { Checkbox, Input, Select, Switch } from '@openbitfun/ui';
import React, { useCallback } from 'react';
import { useI18n } from '@/infrastructure/i18n';
import LocalizedDateTimeField from './LocalizedDateTimeField';
import {
  EVENT_TRIGGER_KINDS,
  type AutomationEventDraft,
  type AutomationTriggerMode,
  type EventTriggerKind,
} from './automationTrigger';
import {
  HOUR_IN_MS,
  toLocalDateTimeInput,
  type JobDraft,
  type JobDraftValidationErrors,
} from './scheduledJobDraft';
import './AutomationTriggerFields.scss';

export interface AutomationTriggerFieldsProps {
  draft: JobDraft;
  onDraftChange: (updater: (draft: JobDraft) => JobDraft) => void;
  validationErrors: JobDraftValidationErrors;
  onValidationErrorsChange: (
    updater: (errors: JobDraftValidationErrors) => JobDraftValidationErrors,
  ) => void;
  disabled?: boolean;
  idPrefix: string;
  /** Host has a stored secret; the field always starts empty on edit. */
  webhookSecretConfigured?: boolean;
}

const AutomationTriggerFields: React.FC<AutomationTriggerFieldsProps> = ({
  draft,
  onDraftChange,
  validationErrors,
  onValidationErrorsChange,
  disabled = false,
  idPrefix,
  webhookSecretConfigured = false,
}) => {
  const { t } = useI18n('common');
  const isEvent = draft.triggerMode === 'event';

  const patchEvent = useCallback(
    (patch: Partial<AutomationEventDraft>) => {
      onDraftChange(current => ({
        ...current,
        event: { ...current.event, ...patch },
      }));
    },
    [onDraftChange],
  );

  const clearError = useCallback(
    (field: keyof JobDraftValidationErrors) => {
      onValidationErrorsChange(current => ({ ...current, [field]: false }));
    },
    [onValidationErrorsChange],
  );

  const clearTriggerErrors = useCallback(() => {
    onValidationErrorsChange(current => ({
      ...current,
      at: false,
      everyValue: false,
      cronExpr: false,
      triggerWebhookPath: false,
      triggerWebhookSecret: false,
      triggerGithubRepository: false,
      triggerGithubEvents: false,
      triggerWaitUntil: false,
    }));
  }, [onValidationErrorsChange]);

  const handleModeChange = useCallback((value: string | number | (string | number)[]) => {
    const triggerMode = value as AutomationTriggerMode;
    clearTriggerErrors();
    onDraftChange(current => ({ ...current, triggerMode }));
  }, [clearTriggerErrors, onDraftChange]);

  const handleEventKindChange = useCallback((value: string | number | (string | number)[]) => {
    const eventKind = value as EventTriggerKind;
    clearTriggerErrors();
    onDraftChange(current => ({
      ...current,
      event: {
        ...current.event,
        eventKind,
        waitUntil: eventKind === 'wait' && !current.event.waitUntil.trim()
          ? toLocalDateTimeInput(new Date(Date.now() + HOUR_IN_MS).toISOString())
          : current.event.waitUntil,
      },
    }));
  }, [clearTriggerErrors, onDraftChange]);

  const modeId = `${idPrefix}-trigger-mode`;
  const eventKindId = `${idPrefix}-event-kind`;

  return (
    <div
      className="openbitfun-automation-trigger"
      data-openbitfun-component="scheduled-jobs-view"
      data-openbitfun-part="trigger"
      data-trigger-mode={draft.triggerMode}
    >
      <div className="openbitfun-automation-trigger__field">
        <label className="openbitfun-automation-trigger__label" htmlFor={modeId}>
          {t('nav.scheduledJobs.trigger.modeLabel')}
        </label>
        <Select
          disabled={disabled}
          size="sm"
          id={modeId}
          value={draft.triggerMode}
          options={[
            { value: 'schedule', label: t('nav.scheduledJobs.trigger.modes.schedule') },
            { value: 'event', label: t('nav.scheduledJobs.trigger.modes.event') },
          ]}
          aria-label={t('nav.scheduledJobs.trigger.modeLabel')}
          onValueChange={handleModeChange}
          data-testid={`${idPrefix}-trigger-mode`}
        />
        <span className="openbitfun-automation-trigger__hint" data-openbitfun-component="scheduled-jobs-view" data-openbitfun-part="eventHint">
          {isEvent
            ? t('nav.scheduledJobs.trigger.modeHints.event')
            : t('nav.scheduledJobs.trigger.modeHints.schedule')}
        </span>
      </div>

      {isEvent && (
        <div className="openbitfun-automation-trigger__event" data-openbitfun-component="scheduled-jobs-view" data-openbitfun-part="eventConfig">
          <div className="openbitfun-automation-trigger__field">
            <label className="openbitfun-automation-trigger__label" htmlFor={eventKindId}>
              {t('nav.scheduledJobs.trigger.eventKindLabel')}
            </label>
            <Select
              disabled={disabled}
              size="sm"
              id={eventKindId}
              value={draft.event.eventKind}
              options={EVENT_TRIGGER_KINDS.map(kind => ({
                value: kind,
                label: kind === 'webhook'
                  ? t('nav.scheduledJobs.trigger.eventKinds.webhook')
                  : kind === 'github'
                    ? t('nav.scheduledJobs.trigger.eventKinds.github')
                    : t('nav.scheduledJobs.trigger.eventKinds.wait'),
              }))}
              aria-label={t('nav.scheduledJobs.trigger.eventKindLabel')}
              onValueChange={handleEventKindChange}
              data-testid={`${idPrefix}-event-kind`}
            />
          </div>

          {draft.event.eventKind === 'webhook' && (
            <>
              <div className="openbitfun-automation-trigger__field">
                <span className="openbitfun-automation-trigger__label">
                  {t('nav.scheduledJobs.trigger.webhookPath')}
                </span>
                <Input
                  disabled={disabled}
                  size="sm"
                  value={draft.event.webhookPath}
                  invalid={validationErrors.triggerWebhookPath}
                  placeholder={t('nav.scheduledJobs.trigger.placeholders.webhookPath')}
                  onChange={(event) => {
                    clearError('triggerWebhookPath');
                    patchEvent({ webhookPath: event.currentTarget.value });
                  }}
                  data-testid={`${idPrefix}-webhook-path`}
                />
                {validationErrors.triggerWebhookPath && (
                  <span className="openbitfun-automation-trigger__error">
                    {t('nav.scheduledJobs.trigger.errors.webhookPath')}
                  </span>
                )}
              </div>

              <div className="openbitfun-automation-trigger__field">
                <span className="openbitfun-automation-trigger__label">
                  {t('nav.scheduledJobs.trigger.webhookSecret')}
                </span>
                <Input
                  disabled={disabled}
                  size="sm"
                  type="password"
                  autoComplete="new-password"
                  value={draft.event.webhookSecret}
                  invalid={validationErrors.triggerWebhookSecret}
                  placeholder={t('nav.scheduledJobs.trigger.placeholders.webhookSecret')}
                  onChange={(event) => {
                    clearError('triggerWebhookSecret');
                    patchEvent({ webhookSecret: event.currentTarget.value });
                  }}
                  data-testid={`${idPrefix}-webhook-secret`}
                />
                <span className="openbitfun-automation-trigger__hint">
                  {t('nav.scheduledJobs.trigger.hints.webhookSecret')}
                </span>
                {webhookSecretConfigured && !draft.event.webhookSecret.trim() ? (
                  <span
                    className="openbitfun-automation-trigger__hint"
                    data-testid={`${idPrefix}-webhook-secret-configured`}
                  >
                    {t('nav.scheduledJobs.trigger.hints.webhookSecretConfigured')}
                  </span>
                ) : null}
                {validationErrors.triggerWebhookSecret && (
                  <span className="openbitfun-automation-trigger__error">
                    {t('nav.scheduledJobs.trigger.errors.webhookSecret')}
                  </span>
                )}
              </div>
            </>
          )}

          {draft.event.eventKind === 'github' && (
            <>
              <div className="openbitfun-automation-trigger__field">
                <span className="openbitfun-automation-trigger__label">
                  {t('nav.scheduledJobs.trigger.githubRepository')}
                </span>
                <Input
                  disabled={disabled}
                  size="sm"
                  value={draft.event.githubRepository}
                  invalid={validationErrors.triggerGithubRepository}
                  placeholder={t('nav.scheduledJobs.trigger.placeholders.githubRepository')}
                  onChange={(event) => {
                    clearError('triggerGithubRepository');
                    patchEvent({ githubRepository: event.currentTarget.value });
                  }}
                  data-testid={`${idPrefix}-github-repository`}
                />
                {validationErrors.triggerGithubRepository && (
                  <span className="openbitfun-automation-trigger__error">
                    {t('nav.scheduledJobs.trigger.errors.githubRepository')}
                  </span>
                )}
              </div>

              <div className="openbitfun-automation-trigger__field">
                <span className="openbitfun-automation-trigger__label">
                  {t('nav.scheduledJobs.trigger.githubEvents')}
                </span>
                <Checkbox
                  checked={draft.event.githubOnPullRequest}
                  disabled={disabled}
                  onCheckedChange={(checked) => {
                    clearError('triggerGithubEvents');
                    patchEvent({ githubOnPullRequest: checked });
                  }}
                  label={t('nav.scheduledJobs.trigger.githubPullRequest')}
                />
                <Checkbox
                  checked={draft.event.githubOnCheckSuite}
                  disabled={disabled}
                  onCheckedChange={(checked) => {
                    clearError('triggerGithubEvents');
                    patchEvent({ githubOnCheckSuite: checked });
                  }}
                  label={t('nav.scheduledJobs.trigger.githubCheckSuite')}
                />
                {validationErrors.triggerGithubEvents && (
                  <span className="openbitfun-automation-trigger__error">
                    {t('nav.scheduledJobs.trigger.errors.githubEvents')}
                  </span>
                )}
              </div>
            </>
          )}

          {draft.event.eventKind === 'wait' && (
            <>
              <div className="openbitfun-automation-trigger__field">
                <span className="openbitfun-automation-trigger__label">
                  {t('nav.scheduledJobs.trigger.waitUntil')}
                </span>
                <LocalizedDateTimeField
                  disabled={disabled}
                  value={draft.event.waitUntil}
                  error={validationErrors.triggerWaitUntil}
                  onChange={(waitUntil) => {
                    clearError('triggerWaitUntil');
                    patchEvent({ waitUntil });
                  }}
                  aria-label={t('nav.scheduledJobs.trigger.waitUntil')}
                />
                {validationErrors.triggerWaitUntil && (
                  <span className="openbitfun-automation-trigger__error">
                    {t('nav.scheduledJobs.trigger.errors.waitUntil')}
                  </span>
                )}
              </div>

              <div className="openbitfun-automation-trigger__field">
                <span className="openbitfun-automation-trigger__label">
                  {t('nav.scheduledJobs.trigger.waitReason')}
                </span>
                <Input
                  disabled={disabled}
                  size="sm"
                  value={draft.event.waitReason}
                  placeholder={t('nav.scheduledJobs.trigger.placeholders.waitReason')}
                  onChange={(event) => patchEvent({ waitReason: event.currentTarget.value })}
                />
              </div>
            </>
          )}

          <label className="openbitfun-automation-trigger__wake" data-openbitfun-component="scheduled-jobs-view" data-openbitfun-part="wakeItem">
            <Switch
              checked={draft.wakeItemOnFailure}
              disabled={disabled}
              aria-label={t('nav.scheduledJobs.trigger.wakeItemTitle')}
              onChange={(event) => {
                const wakeItemOnFailure = event.currentTarget.checked;
                onDraftChange(current => ({ ...current, wakeItemOnFailure }));
              }}
              data-testid={`${idPrefix}-wake-item`}
            />
            <span className="openbitfun-automation-trigger__wakeCopy">
              <strong>{t('nav.scheduledJobs.trigger.wakeItemTitle')}</strong>
              <span>{t('nav.scheduledJobs.trigger.wakeItemDescription')}</span>
            </span>
          </label>
        </div>
      )}
    </div>
  );
};

export default AutomationTriggerFields;
