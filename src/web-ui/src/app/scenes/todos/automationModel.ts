/**
 * Draft <-> automation conversions for the Todos scene.
 *
 * The shared cron draft model stays schedule-shaped because cron is its wire
 * contract. Event triggers need one extra thing it cannot express: the host
 * stores optional `where` conditions under a wire key that the draft has no
 * slot for. Preserving them here means editing an automation's prompt does not
 * silently drop filters that were configured elsewhere.
 */

import type { CronJobTargetRequest, CronJobTargetKind } from '@/infrastructure/api';
import {
  DEFAULT_AGENT_TYPE,
  createEmptyDraft,
  splitInterval,
  timestampMsToLocalDateTimeInput,
  toLocalDateTimeInput,
  formatIntervalValue,
  type JobDraft,
} from '@/app/components/scheduled-jobs/scheduledJobDraft';
import { selectedGithubEvents } from '@/app/components/scheduled-jobs/automationTrigger';
import type {
  AutomationEventTrigger,
  AutomationInput,
  AutomationView,
  EventCondition,
  GithubAutomationWireEvent,
  TestAutomationEventRequest,
} from './automationsApi';

/** The host never returns the secret; this is the only value it exposes. */
export const MASKED_WEBHOOK_SECRET = '********';

type Translate = (key: string, params?: Record<string, unknown>) => string;
type FormatDate = (date: Date | number, options?: Intl.DateTimeFormatOptions) => string;

export function automationTargetKind(view: AutomationView): CronJobTargetKind {
  return view.target.kind;
}

/**
 * Seed the shared editor draft from a persisted automation.
 *
 * A webhook secret is write-only on the host, so the field starts empty rather
 * than carrying the mask back. Saving therefore requires a fresh secret; the
 * editor explains that instead of silently replacing the real one with the
 * literal mask.
 */
export function automationToDraft(
  view: AutomationView,
  defaultAgentType = DEFAULT_AGENT_TYPE,
): JobDraft {
  const draft = createEmptyDraft('', defaultAgentType);
  draft.name = view.name;
  draft.text = view.prompt;
  draft.enabled = view.enabled;

  if (view.target.kind === 'session') {
    draft.sessionId = view.target.sessionId;
  } else {
    draft.agentType = view.target.launch.agentType || defaultAgentType;
  }

  if (view.trigger.kind === 'schedule') {
    const schedule = view.trigger.schedule;
    draft.triggerMode = 'schedule';
    if (schedule.kind === 'at') {
      draft.scheduleKind = 'at';
      draft.at = toLocalDateTimeInput(schedule.at);
    } else if (schedule.kind === 'every') {
      draft.scheduleKind = 'every';
      const interval = splitInterval(schedule.everyMs);
      draft.everyValue = formatIntervalValue(interval.value);
      draft.everyUnit = interval.unit;
      draft.anchorMs = schedule.anchorMs != null
        ? timestampMsToLocalDateTimeInput(schedule.anchorMs)
        : '';
    } else {
      draft.scheduleKind = 'cron';
      draft.expr = schedule.expr;
      draft.tz = schedule.tz ?? '';
    }
    return draft;
  }

  draft.triggerMode = 'event';
  draft.wakeItemOnFailure = view.trigger.event.wakeItemOnFailure;
  const event = view.trigger.event;
  switch (event.kind) {
    case 'webhook':
      draft.event.eventKind = 'webhook';
      draft.event.webhookPath = event.path;
      draft.event.webhookSecret = '';
      break;
    case 'github':
      draft.event.eventKind = 'github';
      draft.event.githubRepository = event.repository;
      draft.event.githubOnPullRequest = event.events.includes('pull_request');
      draft.event.githubOnCheckSuite = event.events.includes('check_suite');
      break;
    case 'wait':
      draft.event.eventKind = 'wait';
      draft.event.waitUntil = toLocalDateTimeInput(event.until);
      draft.event.waitReason = event.reason ?? '';
      break;
  }
  return draft;
}

function preservedConditions(
  base: AutomationView | null | undefined,
  eventKind: AutomationEventTrigger['kind'],
): EventCondition[] {
  if (!base || base.trigger.kind !== 'event') return [];
  const event = base.trigger.event;
  if (event.kind !== eventKind || event.kind === 'wait') return [];
  return event.where ?? [];
}

/** Build the event-trigger input for create/update. Full replacement, as the host requires. */
export function buildEventAutomationInput(
  draft: JobDraft,
  target: CronJobTargetRequest,
  base?: AutomationView | null,
): AutomationInput {
  if (draft.triggerMode !== 'event') {
    throw new Error('buildEventAutomationInput requires an event-mode draft');
  }

  const conditions = preservedConditions(base, draft.event.eventKind);
  const withConditions = conditions.length > 0 ? { where: conditions } : {};
  const wakeItemOnFailure = draft.wakeItemOnFailure;

  let trigger: { kind: 'event'; event: AutomationEventTrigger };
  switch (draft.event.eventKind) {
    case 'webhook':
      trigger = {
        kind: 'event',
        event: {
          kind: 'webhook',
          path: draft.event.webhookPath.trim(),
          secret: draft.event.webhookSecret.trim(),
          wakeItemOnFailure,
          ...withConditions,
        },
      };
      break;
    case 'github':
      trigger = {
        kind: 'event',
        event: {
          kind: 'github',
          repository: draft.event.githubRepository.trim(),
          events: selectedGithubEvents(draft.event),
          wakeItemOnFailure,
          ...withConditions,
        },
      };
      break;
    case 'wait':
      trigger = {
        kind: 'event',
        event: {
          kind: 'wait',
          until: new Date(draft.event.waitUntil).toISOString(),
          ...(draft.event.waitReason.trim() ? { reason: draft.event.waitReason.trim() } : {}),
          wakeItemOnFailure,
        },
      };
      break;
  }

  return {
    name: draft.name.trim(),
    prompt: draft.text.trim(),
    target,
    trigger,
    enabled: draft.enabled,
    ...(base?.itemId ? { itemId: base.itemId } : {}),
  };
}

function conditionValueForPayload(condition: EventCondition): unknown {
  switch (condition.op) {
    case 'in':
      return Array.isArray(condition.value) ? condition.value[0] : condition.value;
    case 'contains':
      return typeof condition.value === 'string' ? condition.value : true;
    case 'exists':
      return true;
    default:
      return condition.value;
  }
}

/**
 * Populate `body.*` values from the automation's own conditions so Test
 * Trigger exercises a matching payload instead of always reporting "no run".
 */
export function buildConditionPayload(conditions: EventCondition[]): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const condition of conditions) {
    const path = condition.path.trim();
    if (condition.op === '!=' || condition.op === '!exists') continue;
    if (condition.value === undefined) continue;

    const segments = path === 'body'
      ? []
      : path.startsWith('body.')
        ? path.slice('body.'.length).split('.').filter(Boolean)
        : null;
    if (segments === null) continue;

    const value = conditionValueForPayload(condition);
    if (segments.length === 0) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        Object.assign(payload, value);
      }
      continue;
    }

    let cursor: Record<string, unknown> = payload;
    for (const segment of segments.slice(0, -1)) {
      const next = cursor[segment];
      if (next && typeof next === 'object' && !Array.isArray(next)) {
        cursor = next as Record<string, unknown>;
      } else {
        const created: Record<string, unknown> = {};
        cursor[segment] = created;
        cursor = created;
      }
    }
    cursor[segments[segments.length - 1]] = value;
  }
  return payload;
}

function conditionsOf(view: AutomationView): EventCondition[] {
  if (view.trigger.kind !== 'event' || view.trigger.event.kind === 'wait') return [];
  return view.trigger.event.where ?? [];
}

function actionForTest(view: AutomationView, kind: GithubAutomationWireEvent): string {
  const conditioned = conditionsOf(view).find(
    condition => condition.path.trim() === 'action'
      && condition.op === '='
      && typeof condition.value === 'string',
  );
  if (conditioned && typeof conditioned.value === 'string') return conditioned.value;
  return kind === 'pull_request' ? 'opened' : 'completed';
}

/**
 * Synthetic ingress event for the Runs/Test Trigger action.
 *
 * Wait triggers have no ingress event — their run is timer-driven — so they
 * return null and the UI does not offer a fake test.
 */
export function buildTestEventRequest(
  view: AutomationView,
  deliveryId: string,
): TestAutomationEventRequest | null {
  if (view.trigger.kind !== 'event') return null;
  const conditions = conditionsOf(view);

  if (view.trigger.event.kind === 'webhook') {
    return {
      source: 'webhook',
      path: view.trigger.event.path,
      deliveryId,
      payload: buildConditionPayload(conditions),
    };
  }

  if (view.trigger.event.kind === 'github') {
    const kind = view.trigger.event.events[0];
    if (!kind) return null;
    return {
      source: 'github',
      kind,
      repository: view.trigger.event.repository,
      action: actionForTest(view, kind),
      deliveryId,
      payload: buildConditionPayload(conditions),
    };
  }

  return null;
}

export function formatAutomationTrigger(
  view: AutomationView,
  t: Translate,
  formatDate: FormatDate,
): string {
  if (view.trigger.kind === 'schedule') {
    const schedule = view.trigger.schedule;
    if (schedule.kind === 'at') {
      return t('schedule.once', {
        at: formatDate(new Date(schedule.at), {
          month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
        }),
      });
    }
    if (schedule.kind === 'every') {
      const interval = splitInterval(schedule.everyMs);
      return t(`schedule.everyUnit.${interval.unit}`, {
        value: formatIntervalValue(interval.value),
      });
    }
    return schedule.tz
      ? t('schedule.cronWithTz', { expr: schedule.expr, tz: schedule.tz })
      : t('schedule.cron', { expr: schedule.expr });
  }

  const event = view.trigger.event;
  switch (event.kind) {
    case 'webhook':
      return t('eventAutomations.trigger.webhook', { path: event.path });
    case 'github':
      return t('eventAutomations.trigger.github', {
        repository: event.repository,
        events: event.events
          .map(kind => (
            kind === 'pull_request'
              ? t('eventAutomations.githubEvents.pull_request')
              : t('eventAutomations.githubEvents.check_suite')
          ))
          .join(t('eventAutomations.githubEventSeparator')),
      });
    case 'wait':
      return t('eventAutomations.trigger.wait', {
        at: formatDate(new Date(event.until), {
          month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
        }),
      });
  }
}
