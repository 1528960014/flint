import { describe, expect, it } from 'vitest';
import { createEmptyDraft, type JobDraft } from '@/app/components/scheduled-jobs/scheduledJobDraft';
import type { CronJobTargetRequest } from '@/infrastructure/api';
import type { AutomationView, EventCondition } from './automationsApi';
import {
  MASKED_WEBHOOK_SECRET,
  automationTargetKind,
  automationToDraft,
  buildConditionPayload,
  buildEventAutomationInput,
  buildTestEventRequest,
  formatAutomationTrigger,
} from './automationModel';

const target: CronJobTargetRequest = {
  kind: 'workspace',
  workspace: { workspaceId: 'ws-1' },
  launch: { agentType: 'Standard' },
};

function view(overrides: Partial<AutomationView> = {}): AutomationView {
  return {
    id: 'automation-1',
    name: 'Deploy check',
    enabled: true,
    prompt: 'Review the deployment.',
    target,
    trigger: {
      kind: 'event',
      event: {
        kind: 'webhook',
        path: '/hooks/deploy',
        secret: MASKED_WEBHOOK_SECRET,
        wakeItemOnFailure: true,
      },
    },
    createdAtMs: 1,
    updatedAtMs: 2,
    hasWebhookSecret: true,
    ...overrides,
  };
}

function webhookWith(where: EventCondition[], itemId?: string): AutomationView {
  return view({
    trigger: {
      kind: 'event',
      event: {
        kind: 'webhook',
        path: '/hooks/deploy',
        secret: MASKED_WEBHOOK_SECRET,
        wakeItemOnFailure: false,
        where,
      },
    },
    ...(itemId ? { itemId } : {}),
  });
}

function draftFor(kind: 'webhook' | 'github' | 'wait'): JobDraft {
  const draft = createEmptyDraft();
  draft.name = 'Deploy check';
  draft.text = 'Review the deployment.';
  draft.triggerMode = 'event';
  draft.wakeItemOnFailure = true;
  draft.event.eventKind = kind;
  if (kind === 'webhook') {
    draft.event.webhookPath = ' /hooks/deploy ';
    draft.event.webhookSecret = ' fresh-secret ';
  }
  if (kind === 'github') {
    draft.event.githubRepository = ' openbitfun/flint ';
    draft.event.githubOnPullRequest = true;
    draft.event.githubOnCheckSuite = true;
  }
  if (kind === 'wait') {
    draft.event.waitUntil = '2026-12-01T09:30';
    draft.event.waitReason = '  release window  ';
  }
  return draft;
}

describe('automationModel', () => {
  it('seeds the draft from an automation without carrying the masked secret back', () => {
    const source = webhookWith([{ path: 'body.branch', op: '=', value: 'main' }]);
    const draft = automationToDraft(source);

    expect(automationTargetKind(source)).toBe('workspace');
    expect(draft.triggerMode).toBe('event');
    expect(draft.event.eventKind).toBe('webhook');
    expect(draft.event.webhookPath).toBe('/hooks/deploy');
    expect(draft.event.webhookSecret).toBe('');
    expect(draft.event.webhookSecret).not.toBe(MASKED_WEBHOOK_SECRET);
    expect(draft.wakeItemOnFailure).toBe(false);
    expect(draft.name).toBe(source.name);
    expect(draft.text).toBe(source.prompt);
  });

  it('builds a webhook input and preserves host conditions and item binding', () => {
    const conditions: EventCondition[] = [
      { path: 'body.branch', op: '=', value: 'main' },
      { path: 'body.label', op: 'exists' },
    ];
    const source = webhookWith(conditions, 'item-9');
    const input = buildEventAutomationInput(draftFor('webhook'), target, source);

    expect(input).toMatchObject({
      name: 'Deploy check',
      prompt: 'Review the deployment.',
      target,
      enabled: true,
      itemId: 'item-9',
      trigger: {
        kind: 'event',
        event: {
          kind: 'webhook',
          path: '/hooks/deploy',
          secret: 'fresh-secret',
          wakeItemOnFailure: true,
          where: conditions,
        },
      },
    });
    expect(JSON.stringify(input)).not.toContain(MASKED_WEBHOOK_SECRET);
  });

  it('drops conditions when the event kind changes instead of misapplying them', () => {
    const source = webhookWith([{ path: 'body.branch', op: '=', value: 'main' }]);
    const input = buildEventAutomationInput(draftFor('github'), target, source);

    expect(input.trigger.kind).toBe('event');
    if (input.trigger.kind !== 'event' || input.trigger.event.kind !== 'github') {
      throw new Error('expected a github trigger');
    }
    expect(input.trigger.event.events).toEqual(['pull_request', 'check_suite']);
    expect(input.trigger.event).not.toHaveProperty('where');
  });

  it('omits empty wait details and serializes the deadline', () => {
    const draft = draftFor('wait');
    const input = buildEventAutomationInput(draft, target);

    expect(input.trigger).toEqual({
      kind: 'event',
      event: {
        kind: 'wait',
        until: new Date('2026-12-01T09:30').toISOString(),
        reason: 'release window',
        wakeItemOnFailure: true,
      },
    });
  });

  it('derives a matching test payload from body conditions and skips negative ones', () => {
    expect(buildConditionPayload([
      { path: 'body.branch', op: '=', value: 'main' },
      { path: 'body.label.name', op: 'contains', value: 'release' },
      { path: 'body.tags', op: 'in', value: ['flint', 'other'] },
      { path: 'body.skip', op: '!=', value: 'yes' },
      { path: 'action', op: '=', value: 'opened' },
    ])).toEqual({
      branch: 'main',
      label: { name: 'release' },
      tags: 'flint',
    });
  });

  it('builds webhook and github test events, and reports wait as untestable', () => {
    const webhook = buildTestEventRequest(
      webhookWith([{ path: 'body.branch', op: '=', value: 'main' }]),
      'delivery-1',
    );
    expect(webhook).toEqual({
      source: 'webhook',
      path: '/hooks/deploy',
      deliveryId: 'delivery-1',
      payload: { branch: 'main' },
    });

    const githubView = view({
      trigger: {
        kind: 'event',
        event: {
          kind: 'github',
          repository: 'openbitfun/flint',
          events: ['check_suite'],
          wakeItemOnFailure: true,
          where: [{ path: 'action', op: '=', value: 'completed' }],
        },
      },
    });
    expect(buildTestEventRequest(githubView, 'delivery-2')).toEqual({
      source: 'github',
      kind: 'check_suite',
      repository: 'openbitfun/flint',
      action: 'completed',
      deliveryId: 'delivery-2',
      payload: {},
    });

    expect(buildTestEventRequest(view({
      trigger: {
        kind: 'event',
        event: {
          kind: 'wait',
          until: '2026-12-01T09:30:00.000Z',
          wakeItemOnFailure: true,
        },
      },
    }), 'delivery-3')).toBeNull();
  });

  it('formats the trigger summary from the event shape', () => {
    const t = (key: string, params?: Record<string, unknown>) =>
      params ? `${key}|${JSON.stringify(params)}` : key;
    const formatDate = (date: Date | number) => new Date(date).toISOString();

    expect(formatAutomationTrigger(webhookWith([]), t, formatDate))
      .toBe('eventAutomations.trigger.webhook|{"path":"/hooks/deploy"}');

    expect(formatAutomationTrigger(view({
      trigger: {
        kind: 'event',
        event: {
          kind: 'github',
          repository: 'openbitfun/flint',
          events: ['pull_request', 'check_suite'],
          wakeItemOnFailure: true,
        },
      },
    }), t, formatDate)).toContain('eventAutomations.trigger.github');
  });
});
