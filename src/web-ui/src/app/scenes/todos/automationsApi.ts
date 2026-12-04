/**
 * Typed client for the host's persisted automations.
 *
 * A schedule trigger is still owned by `CronAPI`: the host does not mirror
 * automation schedule triggers into the cron scheduler, so sending one here
 * would store a trigger that never fires. Event triggers (webhook, GitHub,
 * wait-until) have no cron equivalent and live in this store instead.
 *
 * Wire shapes mirror `flint_automations::types`; every command takes one
 * `{ request }` envelope and returns the unwrapped payload.
 */

import { api } from '@/infrastructure/api/service-api/ApiClient';
import type { CronJobTargetRequest, CronSchedule } from '@/infrastructure/api';
import { createTauriCommandError } from '@/infrastructure/api/errors/TauriCommandError';

export const AUTOMATIONS_COMMANDS = {
  list: 'flint_automations_list',
  get: 'flint_automations_get',
  create: 'flint_automations_create',
  update: 'flint_automations_update',
  remove: 'flint_automations_delete',
  setEnabled: 'flint_automations_set_enabled',
  runs: 'flint_automations_runs',
  testEvent: 'flint_automations_test_event',
} as const;

export const GITHUB_AUTOMATION_WIRE_EVENTS = ['pull_request', 'check_suite'] as const;
export type GithubAutomationWireEvent = (typeof GITHUB_AUTOMATION_WIRE_EVENTS)[number];

export type EventConditionOp = '=' | '!=' | 'in' | 'contains' | 'exists' | '!exists';

/** One condition row; the host serializes the array under `where`. */
export interface EventCondition {
  path: string;
  op: EventConditionOp;
  value?: unknown;
}

export interface WebhookEventTrigger {
  kind: 'webhook';
  path: string;
  /** Plaintext ingress secret. Never readable back from the host. */
  secret: string;
  wakeItemOnFailure: boolean;
  where?: EventCondition[];
}

export interface GithubEventTrigger {
  kind: 'github';
  repository: string;
  events: GithubAutomationWireEvent[];
  wakeItemOnFailure: boolean;
  where?: EventCondition[];
}

export interface WaitEventTrigger {
  kind: 'wait';
  until: string;
  reason?: string;
  wakeItemOnFailure: boolean;
}

export type AutomationEventTrigger =
  | WebhookEventTrigger
  | GithubEventTrigger
  | WaitEventTrigger;

export type AutomationTrigger =
  | {
    kind: 'schedule';
    schedule: CronSchedule;
    wakeItemOnFailure?: boolean;
  }
  | {
    kind: 'event';
    event: AutomationEventTrigger;
  };

export interface AutomationView {
  id: string;
  name: string;
  enabled: boolean;
  prompt: string;
  target: CronJobTargetRequest;
  trigger: AutomationTrigger;
  itemId?: string;
  createdAtMs: number;
  updatedAtMs: number;
  /** The host masks the secret; this only says one is stored. */
  hasWebhookSecret: boolean;
}

export type AutomationRunStatus = 'succeeded' | 'failed';

export interface AutomationRun {
  id: number;
  automationId: string;
  dedupeKey: string;
  triggerKind: string;
  status: AutomationRunStatus;
  detail?: string;
  event?: unknown;
  startedAtMs: number;
  finishedAtMs: number;
}

export interface AutomationInput {
  name: string;
  prompt: string;
  target: CronJobTargetRequest;
  trigger: AutomationTrigger;
  enabled?: boolean;
  itemId?: string;
}

export interface TestAutomationEventRequest {
  source: 'webhook' | 'github';
  kind?: string;
  path?: string;
  repository?: string;
  action?: string;
  deliveryId?: string;
  payload: unknown;
}

interface ListAutomationsResponse {
  automations: AutomationView[];
}

interface DeleteAutomationResponse {
  deleted: boolean;
}

interface AutomationRunsResponse {
  runs: AutomationRun[];
}

function commandError(command: string, error: unknown, request?: unknown): Error {
  return createTauriCommandError(command, error, request) as Error;
}

export class AutomationsAPI {
  async list(): Promise<AutomationView[]> {
    const request = {};
    try {
      const response = await api.invoke<ListAutomationsResponse | null>(
        AUTOMATIONS_COMMANDS.list,
        { request },
      );
      // An unloaded host can answer with no payload; the Todos pane treats
      // that as an empty list instead of crashing on `.filter`.
      return response?.automations ?? [];
    } catch (error) {
      throw commandError(AUTOMATIONS_COMMANDS.list, error, request);
    }
  }

  async get(id: string): Promise<AutomationView> {
    const request = { id };
    try {
      return await api.invoke<AutomationView>(AUTOMATIONS_COMMANDS.get, { request });
    } catch (error) {
      throw commandError(AUTOMATIONS_COMMANDS.get, error, request);
    }
  }

  async create(input: AutomationInput): Promise<AutomationView> {
    try {
      return await api.invoke<AutomationView>(AUTOMATIONS_COMMANDS.create, {
        request: input,
      });
    } catch (error) {
      throw commandError(AUTOMATIONS_COMMANDS.create, error, input);
    }
  }

  /** Full replacement, flattened with `id` exactly as the host deserializes it. */
  async update(id: string, input: AutomationInput): Promise<AutomationView> {
    const request = { id, ...input };
    try {
      return await api.invoke<AutomationView>(AUTOMATIONS_COMMANDS.update, { request });
    } catch (error) {
      throw commandError(AUTOMATIONS_COMMANDS.update, error, request);
    }
  }

  async remove(id: string): Promise<boolean> {
    const request = { id };
    try {
      const response = await api.invoke<DeleteAutomationResponse>(
        AUTOMATIONS_COMMANDS.remove,
        { request },
      );
      return response.deleted;
    } catch (error) {
      throw commandError(AUTOMATIONS_COMMANDS.remove, error, request);
    }
  }

  async setEnabled(id: string, enabled: boolean): Promise<AutomationView> {
    const request = { id, enabled };
    try {
      return await api.invoke<AutomationView>(AUTOMATIONS_COMMANDS.setEnabled, { request });
    } catch (error) {
      throw commandError(AUTOMATIONS_COMMANDS.setEnabled, error, request);
    }
  }

  async runs(id: string, limit?: number): Promise<AutomationRun[]> {
    const request = limit === undefined ? { id } : { id, limit };
    try {
      const response = await api.invoke<AutomationRunsResponse>(
        AUTOMATIONS_COMMANDS.runs,
        { request },
      );
      return response.runs;
    } catch (error) {
      throw commandError(AUTOMATIONS_COMMANDS.runs, error, request);
    }
  }

  /**
   * Feed a synthetic ingress event to the engine. `deliveryId` must be unique
   * per click: the engine deduplicates by it, so a reused id produces no run.
   */
  async testEvent(request: TestAutomationEventRequest): Promise<AutomationRun[]> {
    try {
      return await api.invoke<AutomationRun[]>(AUTOMATIONS_COMMANDS.testEvent, { request });
    } catch (error) {
      throw commandError(AUTOMATIONS_COMMANDS.testEvent, error, request);
    }
  }
}

export const automationsApi = new AutomationsAPI();
