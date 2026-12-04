/**
 * Interval units are entered in one scale and stored in another, so the
 * round trip is the part worth pinning: what the editor shows must rebuild the
 * exact millisecond value the scheduler already had.
 */

import { describe, expect, it } from 'vitest';
import type { CronJob } from '@/infrastructure/api';
import {
  DAY_IN_MS,
  HOUR_IN_MS,
  MINUTE_IN_MS,
  buildAutomationTriggerFromDraft,
  buildScheduleFromDraft,
  createEmptyDraft,
  formatIntervalValue,
  hasValidationErrors,
  jobToDraft,
  splitInterval,
  toLocalDateTimeInput,
  validateDraft,
} from './scheduledJobDraft';
import { createEmptyEventDraft, validateAutomationEventDraft } from './automationTrigger';

function jobWithInterval(everyMs: number): CronJob {
  return {
    id: 'cron_test',
    name: 'test',
    schedule: { kind: 'every', everyMs },
    payload: { text: 'hello' },
    enabled: true,
    target: {
      kind: 'workspace',
      workspace: { workspacePath: '/tmp/workspace' },
      launch: { agentType: 'Standard' },
    },
    createdAtMs: 0,
    configUpdatedAtMs: 0,
    updatedAtMs: 0,
    state: { consecutiveFailures: 0, coalescedRunCount: 0 },
  };
}

describe('splitInterval', () => {
  it('reads a daily interval as days rather than 1440 minutes', () => {
    expect(splitInterval(DAY_IN_MS)).toEqual({ value: 1, unit: 'day' });
    expect(splitInterval(3 * DAY_IN_MS)).toEqual({ value: 3, unit: 'day' });
  });

  it('prefers hours when days do not divide evenly', () => {
    expect(splitInterval(6 * HOUR_IN_MS)).toEqual({ value: 6, unit: 'hour' });
    expect(splitInterval(36 * HOUR_IN_MS)).toEqual({ value: 36, unit: 'hour' });
  });

  it('falls back to minutes for anything finer', () => {
    expect(splitInterval(30 * MINUTE_IN_MS)).toEqual({ value: 30, unit: 'minute' });
    expect(splitInterval(90 * MINUTE_IN_MS)).toEqual({ value: 90, unit: 'minute' });
  });

  it('does not claim a unit for a non-positive interval', () => {
    expect(splitInterval(0).unit).toBe('minute');
  });
});

describe('interval round trip', () => {
  it.each([
    ['daily', DAY_IN_MS],
    ['six hourly', 6 * HOUR_IN_MS],
    ['half hourly', 30 * MINUTE_IN_MS],
    ['awkward', 90 * MINUTE_IN_MS],
  ])('rebuilds the exact interval for a %s job', (_label, everyMs) => {
    const draft = jobToDraft(jobWithInterval(everyMs), 'Standard');
    const schedule = buildScheduleFromDraft(draft);

    expect(schedule).toMatchObject({ kind: 'every', everyMs });
  });
});

describe('formatIntervalValue', () => {
  it('keeps whole numbers whole and trims trailing zeros', () => {
    expect(formatIntervalValue(3)).toBe('3');
    expect(formatIntervalValue(1.5)).toBe('1.5');
    expect(formatIntervalValue(2.0)).toBe('2');
  });
});

describe('createEmptyDraft', () => {
  it('defaults to a readable hourly interval', () => {
    const draft = createEmptyDraft();
    expect(draft.everyValue).toBe('1');
    expect(draft.everyUnit).toBe('hour');
    expect(buildScheduleFromDraft({ ...draft, scheduleKind: 'every' }))
      .toMatchObject({ kind: 'every', everyMs: HOUR_IN_MS });
  });

  it('defaults to schedule mode and keeps event fields inert', () => {
    const draft = createEmptyDraft();
    expect(draft.triggerMode).toBe('schedule');
    expect(draft.wakeItemOnFailure).toBe(true);
    expect(draft.event).toMatchObject({ eventKind: 'webhook', githubOnPullRequest: true });
    const errors = validateDraft('workspace', draft);
    expect(errors.triggerWebhookPath).toBe(false);
    expect(errors.triggerWebhookSecret).toBe(false);
    expect(errors.triggerGithubRepository).toBe(false);
    expect(errors.triggerGithubEvents).toBe(false);
    expect(errors.triggerWaitUntil).toBe(false);
  });
});

describe('event trigger validation', () => {
  const baseDraft = () => ({
    ...createEmptyDraft('Standard'),
    name: 'Deploy watcher',
    text: 'Inspect the deployment',
    agentType: 'Standard',
    triggerMode: 'event' as const,
  });

  it('ignores schedule fields in event mode', () => {
    const draft = {
      ...baseDraft(),
      at: '',
      scheduleKind: 'at' as const,
      event: { ...createEmptyEventDraft(), webhookSecret: 'secret-value' },
    };
    const errors = validateDraft('workspace', draft);
    expect(errors.at).toBe(false);
    expect(errors.cronExpr).toBe(false);
    expect(hasValidationErrors(errors)).toBe(false);
  });

  it('requires a rooted webhook path and secret', () => {
    const draft = {
      ...baseDraft(),
      event: { ...createEmptyEventDraft(), webhookPath: 'hooks/deploy', webhookSecret: ' ' },
    };
    const errors = validateDraft('workspace', draft);
    expect(errors.triggerWebhookPath).toBe(true);
    expect(errors.triggerWebhookSecret).toBe(true);
    expect(hasValidationErrors(errors)).toBe(true);
  });

  it('requires a repository and at least one GitHub event', () => {
    const github = {
      ...createEmptyEventDraft(),
      eventKind: 'github' as const,
      githubRepository: 'owner/repo/extra',
      githubOnPullRequest: false,
      githubOnCheckSuite: false,
    };
    expect(validateAutomationEventDraft(github)).toMatchObject({
      triggerGithubRepository: true,
      triggerGithubEvents: true,
    });
  });

  it('rejects a wait deadline that is not in the future', () => {
    const now = Date.now();
    expect(validateAutomationEventDraft({
      ...createEmptyEventDraft(),
      eventKind: 'wait',
      waitUntil: toLocalDateTimeInput(new Date(now - HOUR_IN_MS).toISOString()),
    }, now).triggerWaitUntil).toBe(true);
    expect(validateAutomationEventDraft({
      ...createEmptyEventDraft(),
      eventKind: 'wait',
      waitUntil: toLocalDateTimeInput(new Date(now + HOUR_IN_MS).toISOString()),
    }, now).triggerWaitUntil).toBe(false);
  });
});

describe('buildAutomationTriggerFromDraft', () => {
  it('builds a schedule trigger from the selected schedule kind', () => {
    const draft = {
      ...createEmptyDraft(),
      scheduleKind: 'every' as const,
      everyValue: '2',
      everyUnit: 'hour' as const,
    };
    expect(buildAutomationTriggerFromDraft(draft)).toEqual({
      kind: 'schedule',
      schedule: { kind: 'every', everyMs: 2 * HOUR_IN_MS },
    });
  });

  it('trims webhook values and carries the wake flag', () => {
    const draft = {
      ...createEmptyDraft(),
      triggerMode: 'event' as const,
      wakeItemOnFailure: false,
      event: {
        ...createEmptyEventDraft(),
        webhookPath: '  /hooks/deploy  ',
        webhookSecret: '  top-secret  ',
      },
    };
    expect(buildAutomationTriggerFromDraft(draft)).toEqual({
      kind: 'event',
      event: {
        kind: 'webhook',
        path: '/hooks/deploy',
        secret: 'top-secret',
        wakeItemOnFailure: false,
      },
    });
  });

  it('emits GitHub events in wire order and skips disabled ones', () => {
    const draft = {
      ...createEmptyDraft(),
      triggerMode: 'event' as const,
      event: {
        ...createEmptyEventDraft(),
        eventKind: 'github' as const,
        githubRepository: ' openbitfun/flint ',
        githubOnPullRequest: false,
        githubOnCheckSuite: true,
      },
    };
    expect(buildAutomationTriggerFromDraft(draft)).toMatchObject({
      kind: 'event',
      event: {
        kind: 'github',
        repository: 'openbitfun/flint',
        events: ['check_suite'],
      },
    });
  });

  it('converts a wait deadline to an ISO timestamp and omits an empty reason', () => {
    const until = new Date(Date.now() + HOUR_IN_MS);
    until.setSeconds(0, 0);
    const draft = {
      ...createEmptyDraft(),
      triggerMode: 'event' as const,
      event: {
        ...createEmptyEventDraft(),
        eventKind: 'wait' as const,
        waitUntil: toLocalDateTimeInput(until.toISOString()),
        waitReason: '   ',
      },
    };
    expect(buildAutomationTriggerFromDraft(draft)).toEqual({
      kind: 'event',
      event: { kind: 'wait', until: until.toISOString(), wakeItemOnFailure: true },
    });
  });
});
