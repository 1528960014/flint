import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTOMATIONS_COMMANDS,
  AutomationsAPI,
  type AutomationInput,
  type AutomationRun,
  type AutomationView,
} from './automationsApi';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({
  api: { invoke: invokeMock },
}));

const input: AutomationInput = {
  name: 'Deploy check',
  prompt: 'Review the deployment.',
  target: { kind: 'workspace', workspace: { workspaceId: 'ws-1' }, launch: { agentType: 'Standard' } },
  trigger: {
    kind: 'event',
    event: {
      kind: 'webhook',
      path: '/hooks/deploy',
      secret: 's3cret',
      wakeItemOnFailure: true,
    },
  },
  enabled: true,
};

const view: AutomationView = {
  id: 'automation-1',
  name: input.name,
  enabled: true,
  prompt: input.prompt,
  target: input.target,
  trigger: input.trigger,
  createdAtMs: 1,
  updatedAtMs: 2,
  hasWebhookSecret: true,
};

const run: AutomationRun = {
  id: 7,
  automationId: view.id,
  dedupeKey: 'delivery-1',
  triggerKind: 'webhook',
  status: 'succeeded',
  startedAtMs: 10,
  finishedAtMs: 20,
};

describe('AutomationsAPI', () => {
  const api = new AutomationsAPI();

  beforeEach(() => {
    invokeMock.mockReset();
  });

  it('lists automations through the request envelope and unwraps the list', async () => {
    invokeMock.mockResolvedValue({ automations: [view] });

    await expect(api.list()).resolves.toEqual([view]);
    expect(invokeMock).toHaveBeenCalledWith(AUTOMATIONS_COMMANDS.list, { request: {} });
  });

  it('treats a null list payload as an empty list', async () => {
    invokeMock.mockResolvedValue(null);

    await expect(api.list()).resolves.toEqual([]);
  });

  it('gets one automation by id', async () => {
    invokeMock.mockResolvedValue(view);

    await expect(api.get(view.id)).resolves.toEqual(view);
    expect(invokeMock).toHaveBeenCalledWith(AUTOMATIONS_COMMANDS.get, {
      request: { id: view.id },
    });
  });

  it('creates with the full input as the request body', async () => {
    invokeMock.mockResolvedValue(view);

    await expect(api.create(input)).resolves.toEqual(view);
    expect(invokeMock).toHaveBeenCalledWith(AUTOMATIONS_COMMANDS.create, { request: input });
  });

  it('updates with id flattened beside the replacement input', async () => {
    invokeMock.mockResolvedValue(view);

    await api.update(view.id, input);

    expect(invokeMock).toHaveBeenCalledWith(AUTOMATIONS_COMMANDS.update, {
      request: { id: view.id, ...input },
    });
  });

  it('deletes and returns the host deletion flag', async () => {
    invokeMock.mockResolvedValue({ deleted: true });

    await expect(api.remove(view.id)).resolves.toBe(true);
    expect(invokeMock).toHaveBeenCalledWith(AUTOMATIONS_COMMANDS.remove, {
      request: { id: view.id },
    });
  });

  it('sets the enabled flag', async () => {
    invokeMock.mockResolvedValue({ ...view, enabled: false });

    await api.setEnabled(view.id, false);

    expect(invokeMock).toHaveBeenCalledWith(AUTOMATIONS_COMMANDS.setEnabled, {
      request: { id: view.id, enabled: false },
    });
  });

  it('loads runs with an optional limit and unwraps the list', async () => {
    invokeMock.mockResolvedValue({ runs: [run] });

    await expect(api.runs(view.id, 50)).resolves.toEqual([run]);
    expect(invokeMock).toHaveBeenCalledWith(AUTOMATIONS_COMMANDS.runs, {
      request: { id: view.id, limit: 50 },
    });
  });

  it('sends a test event and returns the runs it produced', async () => {
    const event = {
      source: 'webhook' as const,
      path: '/hooks/deploy',
      deliveryId: 'test-1',
      payload: { branch: 'main' },
    };
    invokeMock.mockResolvedValue([run]);

    await expect(api.testEvent(event)).resolves.toEqual([run]);
    expect(invokeMock).toHaveBeenCalledWith(AUTOMATIONS_COMMANDS.testEvent, { request: event });
  });

  it('wraps a host error with the command and request context', async () => {
    invokeMock.mockRejectedValue(new Error('secret rejected'));

    await expect(api.create(input)).rejects.toMatchObject({
      isTauriCommandError: true,
      context: {
        command: AUTOMATIONS_COMMANDS.create,
        request: input,
      },
    });
  });
});
