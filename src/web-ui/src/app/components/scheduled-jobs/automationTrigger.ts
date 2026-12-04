/**
 * Event-trigger draft model for automations.
 *
 * The scheduler accepts `at` / `every` / `cron` only. Event triggers are
 * modelled here for both editors, then written to the persisted automations
 * service through `AutomationInput`; they never enter `CreateCronJobRequest`.
 */

import type { CronSchedule } from '@/infrastructure/api';

export const AUTOMATION_TRIGGER_MODES = ['schedule', 'event'] as const;
export type AutomationTriggerMode = (typeof AUTOMATION_TRIGGER_MODES)[number];

export const EVENT_TRIGGER_KINDS = ['webhook', 'github', 'wait'] as const;
export type EventTriggerKind = (typeof EVENT_TRIGGER_KINDS)[number];

export const GITHUB_AUTOMATION_EVENTS = ['pull_request', 'check_suite'] as const;
export type GithubAutomationEvent = (typeof GITHUB_AUTOMATION_EVENTS)[number];

export interface AutomationEventDraft {
  eventKind: EventTriggerKind;
  webhookPath: string;
  webhookSecret: string;
  githubRepository: string;
  githubOnPullRequest: boolean;
  githubOnCheckSuite: boolean;
  waitUntil: string;
  waitReason: string;
}

export interface AutomationEventValidationErrors {
  triggerWebhookPath: boolean;
  triggerWebhookSecret: boolean;
  triggerGithubRepository: boolean;
  triggerGithubEvents: boolean;
  triggerWaitUntil: boolean;
}

export const EMPTY_EVENT_VALIDATION_ERRORS: AutomationEventValidationErrors = Object.freeze({
  triggerWebhookPath: false,
  triggerWebhookSecret: false,
  triggerGithubRepository: false,
  triggerGithubEvents: false,
  triggerWaitUntil: false,
});

export function createEmptyEventDraft(): AutomationEventDraft {
  return {
    eventKind: 'webhook',
    webhookPath: '/hooks/automation',
    webhookSecret: '',
    githubRepository: '',
    githubOnPullRequest: true,
    githubOnCheckSuite: false,
    waitUntil: '',
    waitReason: '',
  };
}

export function hasAutomationEventErrors(errors: AutomationEventValidationErrors): boolean {
  return (
    errors.triggerWebhookPath
    || errors.triggerWebhookSecret
    || errors.triggerGithubRepository
    || errors.triggerGithubEvents
    || errors.triggerWaitUntil
  );
}

export function isWebhookPath(value: string): boolean {
  const path = value.trim();
  return path.startsWith('/') && !/\s/.test(path);
}

export function isGithubRepository(value: string): boolean {
  return /^[^/\s]+\/[^/\s]+$/.test(value.trim());
}

/**
 * Local validation only. The host handler still verifies the path is unused,
 * the secret strength, and repository access.
 */
export function validateAutomationEventDraft(
  event: AutomationEventDraft,
  nowMs = Date.now(),
): AutomationEventValidationErrors {
  const isWebhook = event.eventKind === 'webhook';
  const isGithub = event.eventKind === 'github';
  const isWait = event.eventKind === 'wait';
  const waitTimestamp = new Date(event.waitUntil).getTime();

  return {
    triggerWebhookPath: isWebhook && !isWebhookPath(event.webhookPath),
    triggerWebhookSecret: isWebhook && !event.webhookSecret.trim(),
    triggerGithubRepository: isGithub && !isGithubRepository(event.githubRepository),
    triggerGithubEvents: isGithub && !event.githubOnPullRequest && !event.githubOnCheckSuite,
    triggerWaitUntil:
      isWait
      && (
        !event.waitUntil.trim()
        || !Number.isFinite(waitTimestamp)
        || waitTimestamp <= nowMs
      ),
  };
}

export type AutomationTriggerEvent =
  | {
    kind: 'webhook';
    path: string;
    secret: string;
    wakeItemOnFailure: boolean;
  }
  | {
    kind: 'github';
    repository: string;
    events: GithubAutomationEvent[];
    wakeItemOnFailure: boolean;
  }
  | {
    kind: 'wait';
    until: string;
    reason?: string;
    wakeItemOnFailure: boolean;
  };

export type AutomationTrigger =
  | { kind: 'schedule'; schedule: CronSchedule }
  | { kind: 'event'; event: AutomationTriggerEvent };

/** Events selected in the draft, in wire order, without duplicates. */
export function selectedGithubEvents(event: AutomationEventDraft): GithubAutomationEvent[] {
  const events: GithubAutomationEvent[] = [];
  if (event.githubOnPullRequest) events.push('pull_request');
  if (event.githubOnCheckSuite) events.push('check_suite');
  return events;
}
