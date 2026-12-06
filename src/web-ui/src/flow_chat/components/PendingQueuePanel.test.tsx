/**
 * @vitest-environment jsdom
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PendingQueuePanel } from './PendingQueuePanel';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';

const mocks = vi.hoisted(() => ({
  drainPendingQueueForSession: vi.fn(),
  promoteForExplicitDrain: vi.fn(() => true),
  queueRemove: vi.fn(),
  queueSetStatus: vi.fn(),
  cancelSessionTask: vi.fn(),
  items: [] as Array<Record<string, unknown>>,
}));

const queuedItem = {
  id: 'queued-1',
  sessionId: 'session-1',
  content: 'steer this turn',
  timestamp: 1,
  status: 'queued',
  retryCount: 0,
  imageContexts: [{ id: 'image-1' }, { id: 'image-2' }, { id: 'image-3' }],
  imageDisplayData: [{ id: 'image-1' }, { id: 'image-2' }, { id: 'image-3' }],
};

vi.mock('../services/hostDialogQueue', () => ({ hostQueueSupported: () => false }));
vi.mock('./HostPendingQueuePanel', () => ({ HostPendingQueuePanel: () => null }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/infrastructure/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

vi.mock('../state-machine', () => ({
  stateMachineManager: {
    get: () => ({
      getContext: () => ({ currentDialogTurnId: 'turn-1' }),
    }),
  },
}));

vi.mock('../store/FlowChatStore', () => ({
  FlowChatStore: {
    getInstance: () => ({
      getState: () => ({ sessions: new Map() }),
      subscribe: () => () => undefined,
    }),
  },
}));

vi.mock('../services/flow-chat-manager/PendingQueueModule', () => ({
  pendingQueueManager: {
    list: () => mocks.items,
    subscribe: () => () => undefined,
    setStatus: mocks.queueSetStatus,
    remove: mocks.queueRemove,
    promoteForExplicitDrain: mocks.promoteForExplicitDrain,
  },
}));

vi.mock('../services/FlowChatManager', () => ({
  FlowChatManager: {
    getInstance: () => ({
      drainPendingQueueForSession: mocks.drainPendingQueueForSession,
      cancelSessionTask: mocks.cancelSessionTask,
    }),
  },
}));

vi.mock('../services/interruptedTurnRecoveryGate', () => ({
  interruptedTurnRecoveryGate: {
    subscribe: () => () => undefined,
    getSnapshot: () => 0,
    isSessionInFlight: () => false,
  },
}));

vi.mock('../../shared/notification-system', () => ({
  notificationService: {
    warning: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@/shared/utils/logger', () => ({
  createLogger: () => ({
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

describe('PendingQueuePanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.drainPendingQueueForSession.mockResolvedValue(undefined);
    mocks.cancelSessionTask.mockResolvedValue(true);
    mocks.items = [queuedItem];
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useOrchestrationStore.setState({ queueBySession: {} });
    vi.clearAllMocks();
  });

  it('renders nothing when the queue is empty', async () => {
    mocks.items = [];
    await act(async () => {
      root.render(
        <PendingQueuePanel
          sessionId="session-1"
          onRestoreToComposer={() => true}
        />,
      );
    });

    expect(container.innerHTML).toBe('');
  });

  it('renders an independent compact row with leading dot, attachment count, and exactly two icon actions', async () => {
    await act(async () => {
      root.render(
        <PendingQueuePanel
          sessionId="session-1"
          onRestoreToComposer={() => true}
        />,
      );
    });

    expect(container.querySelector('[data-openbitfun-part="header"]')).toBeNull();
    expect(container.querySelector('[aria-label="pendingQueue.actions.more"]')).toBeNull();
    expect(container.querySelectorAll('.openbitfun-pending-queue-panel__dot')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="pending-queue-steer"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="pending-queue-remove"]')).toHaveLength(1);

    const attachmentBadge = container.querySelector('[data-openbitfun-part="attachmentCount"]');
    expect(attachmentBadge?.textContent).toBe('3');
    const messageLine = attachmentBadge?.closest('[data-openbitfun-part="message"]');
    expect(messageLine?.querySelector('[data-openbitfun-product-part="preview"]')?.textContent).toBe('steer this turn');
    expect(attachmentBadge?.previousElementSibling?.getAttribute('data-openbitfun-product-part')).toBe('preview');
    expect(attachmentBadge?.getAttribute('role')).toBe('img');
    expect(attachmentBadge?.getAttribute('aria-label')).toBe('pendingQueue.attachmentCount');
  });

  it('interrupts the active turn before promoting send-now', async () => {
    await act(async () => {
      root.render(<PendingQueuePanel sessionId="session-1" onRestoreToComposer={() => true} />);
    });
    await act(async () => container.querySelector<HTMLButtonElement>(
      '[data-testid="pending-queue-steer"]',
    )!.click());
    expect(mocks.cancelSessionTask).toHaveBeenCalledWith('session-1');
    expect(mocks.queueSetStatus).toHaveBeenCalledWith('session-1', 'queued-1', 'sending_now');
    expect(mocks.promoteForExplicitDrain).toHaveBeenCalledWith('session-1', 'queued-1');
    expect(mocks.drainPendingQueueForSession).toHaveBeenCalledWith('session-1', {
      allowInterruptedRecoveryAbandon: true,
    });
    expect(mocks.queueRemove).not.toHaveBeenCalled();
  });

  it('interrupts only once while send-now is in flight', async () => {
    const cancellation = Promise.withResolvers<boolean>();
    mocks.cancelSessionTask.mockImplementation(() => cancellation.promise);

    await act(async () => {
      root.render(
        <PendingQueuePanel
          sessionId="session-1"
          onRestoreToComposer={() => true}
        />,
      );
    });
    const sendNowButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="pending-queue-steer"]',
    );
    expect(sendNowButton).not.toBeNull();

    act(() => {
      sendNowButton!.click();
      sendNowButton!.click();
    });

    expect(mocks.cancelSessionTask).toHaveBeenCalledTimes(1);
    expect(mocks.queueSetStatus).toHaveBeenCalledTimes(1);
    expect(mocks.promoteForExplicitDrain).not.toHaveBeenCalled();

    await act(async () => {
      cancellation.resolve(true);
      await Promise.resolve();
    });
    expect(mocks.promoteForExplicitDrain).toHaveBeenCalledTimes(1);
  });

  it('restores to composer when clicking the message text and removes only an accepted draft', async () => {
    const onRestoreToComposer = vi.fn(() => true);
    await act(async () => {
      root.render(
        <PendingQueuePanel
          sessionId="session-1"
          onRestoreToComposer={onRestoreToComposer}
        />,
      );
    });

    const previewButton = container.querySelector<HTMLButtonElement>(
      '[data-openbitfun-product-part="preview"]',
    );
    expect(previewButton).not.toBeNull();
    expect(previewButton?.tagName).toBe('BUTTON');

    await act(async () => {
      previewButton!.click();
    });

    expect(onRestoreToComposer).toHaveBeenCalledWith(expect.objectContaining({
      id: 'queued-1',
      content: 'steer this turn',
    }));
    expect(mocks.queueRemove).toHaveBeenCalledWith('session-1', 'queued-1');
  });

  it('keeps the queued item when ChatInput rejects restoration', async () => {
    const onRestoreToComposer = vi.fn(() => false);
    await act(async () => {
      root.render(
        <PendingQueuePanel
          sessionId="session-1"
          onRestoreToComposer={onRestoreToComposer}
        />,
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-openbitfun-product-part="preview"]')!.click();
    });

    expect(onRestoreToComposer).toHaveBeenCalledTimes(1);
    expect(mocks.queueRemove).not.toHaveBeenCalled();
  });

  it('removes a queued item when clicking the remove icon button', async () => {
    await act(async () => {
      root.render(<PendingQueuePanel sessionId="session-1" onRestoreToComposer={() => true} />);
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="pending-queue-remove"]')!.click();
    });

    expect(mocks.queueRemove).toHaveBeenCalledWith('session-1', 'queued-1');
  });

  it('renders failed items clearly alongside queued items without collapse chrome', async () => {
    mocks.items = [
      queuedItem,
      { id: 'failed-1', sessionId: 'session-1', content: 'retry me', timestamp: 2, status: 'failed', retryCount: 1 },
    ];
    await act(async () => {
      root.render(<PendingQueuePanel sessionId="session-1" onRestoreToComposer={() => true} />);
    });

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('steer this turn');
    expect(rows[1].textContent).toContain('retry me');
    expect(rows[1].textContent).toContain('pendingQueue.statusFailed');
    expect(rows[1].querySelector('[data-testid="pending-queue-remove"]')).not.toBeNull();
    expect(container.querySelector('[data-openbitfun-part="header"]')).toBeNull();
  });

  it('shows a retried item that is sending again as sending and disables edits and actions', async () => {
    const onRestoreToComposer = vi.fn(() => true);
    mocks.items = [
      { id: 'retry-1', sessionId: 'session-1', content: 'second attempt', timestamp: 2, status: 'sending', retryCount: 1 },
    ];
    await act(async () => {
      root.render(<PendingQueuePanel sessionId="session-1" onRestoreToComposer={onRestoreToComposer} />);
    });

    const row = container.querySelector('li')!;
    expect(row.getAttribute('data-openbitfun-state')).toBe('sending');
    expect(row.textContent).toContain('pendingQueue.statusQueuedSending');
    expect(row.querySelector('[data-openbitfun-part="message"] [data-openbitfun-part="status"]')).toBeNull();
    expect(row.textContent).not.toContain('pendingQueue.statusFailed');
    expect(row.querySelector('[data-openbitfun-tone="danger"]')).toBeNull();
    expect(row.querySelector<HTMLButtonElement>('[data-testid="pending-queue-steer"]')?.disabled).toBe(true);
    expect(row.querySelector<HTMLButtonElement>('[data-testid="pending-queue-remove"]')?.disabled).toBe(true);
    const preview = row.querySelector<HTMLElement>('[data-openbitfun-product-part="preview"]')!;
    expect(preview.tagName).not.toBe('BUTTON');
    await act(async () => { preview.click(); });
    expect(onRestoreToComposer).not.toHaveBeenCalled();
    expect(mocks.queueRemove).not.toHaveBeenCalled();
  });

  it('renders host ACP queued items safely when composerDraft omits contexts (workspace-switch crash regression)', async () => {
    mocks.items = [];
    const loadQueueSpy = vi
      .spyOn(useOrchestrationStore.getState(), 'loadQueue')
      .mockResolvedValue(undefined);
    const cancelSpy = vi
      .spyOn(useOrchestrationStore.getState(), 'cancelQueueMessage')
      .mockResolvedValue(true);
    const onRestoreToComposer = vi.fn(() => true);

    // Reproduce the exact malformed payload that previously threw
    // TypeError: Cannot read properties of undefined (reading 'filter')
    useOrchestrationStore.setState({
      queueBySession: {
        'session-1': [
          {
            id: 'host-partial-1',
            sessionId: 'session-1',
            content: 'full prompt body',
            mode: 'queue',
            createdAt: '2026-12-06T08:53:24.000Z',
            status: 'pending',
            composerDraft: { value: 'partial draft summary' } as unknown as {
              value: string;
              contexts: [];
              pendingLargePastes: Record<string, string>;
            },
          },
          {
            id: 'host-wakeup-hidden',
            sessionId: 'session-1',
            content: 'internal delivery wakeup',
            mode: 'queue',
            createdAt: '2026-12-06T08:53:24.000Z',
            status: 'pending',
            origin: 'flint-super-agent-delivery',
            composerDraft: { value: 'hidden wakeup' } as unknown as {
              value: string;
              contexts: [];
              pendingLargePastes: Record<string, string>;
            },
          },
        ],
      },
    });

    try {
      await act(async () => {
        root.render(
          <PendingQueuePanel
            sessionId="session-1"
            flintAcpQueue
            onRestoreToComposer={onRestoreToComposer}
          />,
        );
      });

      const rows = container.querySelectorAll('li');
      expect(rows).toHaveLength(1);
      expect(rows[0].textContent).toContain('partial draft summary');
      expect(rows[0].textContent).not.toContain('hidden wakeup');

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-openbitfun-product-part="preview"]')!.click();
      });

      expect(onRestoreToComposer).toHaveBeenCalledWith(expect.objectContaining({
        id: 'host-partial-1',
        composerDraft: {
          value: 'partial draft summary',
          contexts: [],
          pendingLargePastes: {},
        },
      }));
    } finally {
      loadQueueSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });
});
