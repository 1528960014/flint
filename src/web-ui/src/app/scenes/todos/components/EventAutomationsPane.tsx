/**
 * Event-trigger automatons attached to the Todos scene.
 *
 * Kept separate from the cron-backed occurrence list: these records have no
 * schedule, so they cannot be placed on the calendar. Enable/disable, history,
 * test ingress, edit and delete all round-trip through `automationsApi`.
 */

import { Button, Icon, IconButton, Switch, Tooltip } from '@openbitfun/ui';
import React from 'react';
import { CalendarClock, FlaskConical, ListChecks, Pencil, Trash2 } from 'lucide-react';

import { useI18n } from '@/infrastructure/i18n';
import type { AutomationView } from '../automationsApi';
import { formatAutomationTrigger } from '../automationModel';
import './EventAutomationsPane.scss';

export interface EventAutomationsPaneProps {
  automations: AutomationView[];
  loading: boolean;
  onCreate: () => void;
  onEdit: (automation: AutomationView) => void;
  onDelete: (automation: AutomationView, trigger?: HTMLElement) => void;
  onToggleEnabled: (automation: AutomationView, enabled: boolean) => void;
  onShowRuns: (automation: AutomationView) => void;
  onTestTrigger: (automation: AutomationView) => void;
  testingId?: string | null;
}

const EventAutomationsPane: React.FC<EventAutomationsPaneProps> = ({
  automations,
  loading,
  onCreate,
  onEdit,
  onDelete,
  onToggleEnabled,
  onShowRuns,
  onTestTrigger,
  testingId = null,
}) => {
  const { t, formatDate } = useI18n(['scenes/todos', 'common']);

  return (
    <section
      className="flint-event-automations"
      aria-label={t('eventAutomations.title')}
      data-openbitfun-scene="todos"
      data-openbitfun-part="eventAutomations"
      data-testid="event-automations-pane"
    >
      <header className="flint-event-automations__head">
        <h3 className="flint-event-automations__title">{t('eventAutomations.title')}</h3>
        <span className="flint-event-automations__hint">{t('eventAutomations.hint')}</span>
        <Button
          size="sm"
          variant="outline"
          leadingIcon={<Icon name="plus" size="md" />}
          onClick={onCreate}
          data-testid="event-automations-new"
        >
          {t('eventAutomations.new')}
        </Button>
      </header>

      {loading ? (
        <p className="flint-event-automations__empty" data-testid="event-automations-loading">
          {t('eventAutomations.loading')}
        </p>
      ) : automations.length === 0 ? (
        <p className="flint-event-automations__empty" data-testid="event-automations-empty">
          {t('eventAutomations.empty')}
        </p>
      ) : (
        <div className="flint-event-automations__rows">
          {automations.map((automation) => {
            const testable = automation.trigger.kind === 'event'
              && automation.trigger.event.kind !== 'wait';
            return (
              <div
                key={automation.id}
                className="flint-event-automations__row"
                data-openbitfun-state={automation.enabled ? 'enabled' : 'disabled'}
                data-testid="event-automation-row"
              >
                <div className="flint-event-automations__row-main">
                  <div className="flint-event-automations__row-title">
                    <span className="flint-event-automations__row-name">{automation.name}</span>
                    {!automation.enabled ? (
                      <span className="flint-event-automations__badge">
                        {t('eventAutomations.disabled')}
                      </span>
                    ) : null}
                  </div>
                  <span className="flint-event-automations__trigger">
                    <CalendarClock size={13} aria-hidden="true" />
                    {formatAutomationTrigger(automation, t, formatDate)}
                  </span>
                </div>

                <div className="flint-event-automations__actions">
                  <Switch
                    checked={automation.enabled}
                    aria-label={t('eventAutomations.toggle', { name: automation.name })}
                    onChange={(event) => onToggleEnabled(automation, event.currentTarget.checked)}
                  />
                  <Tooltip
                    content={testable
                      ? t('eventAutomations.testHint')
                      : t('eventAutomations.testUnavailable')}
                  >
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      leadingIcon={<FlaskConical size={14} aria-hidden="true" />}
                      disabled={!testable || testingId === automation.id}
                      loading={testingId === automation.id}
                      aria-label={t('eventAutomations.testFor', { name: automation.name })}
                      onClick={() => onTestTrigger(automation)}
                      data-testid={`event-automation-test-${automation.id}`}
                    >
                      {t('eventAutomations.test')}
                    </Button>
                  </Tooltip>
                  <Tooltip content={t('eventAutomations.runsHint')}>
                    <Button
                      type="button"
                      size="sm"
                      variant="quiet"
                      leadingIcon={<ListChecks size={14} aria-hidden="true" />}
                      aria-label={t('eventAutomations.runsFor', { name: automation.name })}
                      onClick={() => onShowRuns(automation)}
                      data-testid={`event-automation-runs-${automation.id}`}
                    >
                      {t('eventAutomations.runs')}
                    </Button>
                  </Tooltip>
                  <div className="flint-event-automations__icon-actions">
                    <Tooltip content={t('actions.edit')}>
                      <IconButton
                        type="button"
                        size="sm"
                        aria-label={t('eventAutomations.editFor', { name: automation.name })}
                        icon={<Pencil size={14} aria-hidden="true" />}
                        onClick={() => onEdit(automation)}
                      />
                    </Tooltip>
                    <Tooltip content={t('actions.delete')}>
                      <IconButton
                        type="button"
                        size="sm"
                        tone="danger"
                        aria-label={t('eventAutomations.deleteFor', { name: automation.name })}
                        icon={<Trash2 size={14} aria-hidden="true" />}
                        onClick={event => onDelete(automation, event.currentTarget)}
                      />
                    </Tooltip>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};

export default EventAutomationsPane;
