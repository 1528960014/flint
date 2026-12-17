// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_SURFACE_ID, activateSurface } from '@/infrastructure/peer-device/deviceSurface';
import type { FlintItem } from '@/core/orchestration/types';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import { orchestrationApi } from '@/core/orchestration/orchestrationApi';
import { superAgentApi } from '@/core/super-agent/superAgentApi';
import { useSuperAgentStore } from '@/core/super-agent/useSuperAgentStore';
import { openBackgroundWorkerSession } from '@/flow_chat/services/openBackgroundWorkerSession';
import { notificationService } from '@/shared/notification-system';
import { clearPendingComments, getPendingComments } from '@/core/orchestration/flint-item-pending-comments';
import { createTestI18nT } from '@/test/i18nTestUtils';
import BackgroundWorkerBar from '@/app/components/NavPanel/components/BackgroundWorkerBar';
import ItemsPanel from './ItemsPanel';

vi.mock('@/infrastructure/i18n', async () => {
  const { createTestI18nT } = await import('@/test/i18nTestUtils');
  return {
    useI18n: () => ({
      t: createTestI18nT('components'),
      formatDate: (date: Date | number) => new Date(date).toISOString().slice(0, 10),
      formatRelativeTime: (date: Date | number) => new Date(date).toISOString(),
    }),
  };
});

vi.mock('@openbitfun/ui', () => ({
  Button: ({
    children,
    onClick,
    disabled,
    'data-testid': testId,
    ...rest
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    'data-testid'?: string;
  } & Record<string, unknown>) => (
    <button type="button" data-testid={testId} disabled={disabled} onClick={onClick} {...rest}>
      {children}
    </button>
  ),
  IconButton: ({
    onClick,
    disabled,
    'aria-label': ariaLabel,
    'data-testid': testId,
  }: {
    onClick?: () => void;
    disabled?: boolean;
    'aria-label'?: string;
    'data-testid'?: string;
  }) => (
    <button type="button" aria-label={ariaLabel} data-testid={testId} disabled={disabled} onClick={onClick} />
  ),
  OverflowText: ({ children }: React.PropsWithChildren) => <span>{children}</span>,
  Tooltip: ({ children }: React.PropsWithChildren) => <>{children}</>,
  Icon: () => <svg aria-hidden="true" />,
  createOverlayPortal: (node: React.ReactNode) => node,
  hasOverlayLayers: () => false,
}));

vi.mock('@/infrastructure/appearance/runtime/AppearanceOverlayHost', () => ({
  getAppearanceOverlayHost: () => {
    if (!document.querySelector('[data-openbitfun-overlay-host]')) {
      const host = document.createElement('div');
      host.setAttribute('data-openbitfun-overlay-host', '');
      document.body.append(host);
    }
    return document.querySelector('[data-openbitfun-overlay-host]');
  },
}));
vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({ api: {} }));
vi.mock('@/flow_chat/services/openBackgroundWorkerSession', () => ({ openBackgroundWorkerSession: vi.fn(async () => {}) }));
vi.mock('@/shared/notification-system', () => ({ notificationService: { error: vi.fn() } }));

const STORAGE_PREFIX = 'flint.orchestration.v1.local.';

function ensureOverlayHost(): void {
  if (!document.querySelector('[data-openbitfun-overlay-host]')) {
    const host = document.createElement('div');
    host.setAttribute('data-openbitfun-overlay-host', '');
    document.body.append(host);
  }
}

let root: Root;
let container: HTMLDivElement;

function baseItem(overrides: Partial<FlintItem>): FlintItem {
  return {
    id: 'item-1',
    number: 1,
    version: 1,
    title: 'Fix the flaky test',
    description: '',
    doneMeans: 'suite is green',
    status: 'in_progress',
    waitingNote: null,
    workspacePath: null,
    sessionId: null,
    questions: [],
    links: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function resetStore(items: FlintItem[], selectedItemId: string | null = null): void {
  useOrchestrationStore.setState({
    items,
    eventsByItem: {},
    hasEarlierEventsByItem: {},
    workers: [],
    queueBySession: {},
    deliveryModeBySession: {},
    itemsFilter: 'all',
    selectedItemId,
    seenEventIds: {},
    itemsLoaded: true,
    workersLoaded: false,
    itemsLoadError: null,
    workersLoadError: null,
  });
  for (const entry of items) clearPendingComments(entry.id);
}

beforeEach(() => {
  activateSurface(LOCAL_SURFACE_ID);
  window.localStorage.clear();
  ensureOverlayHost();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.querySelectorAll('[data-openbitfun-overlay-host]').forEach(node => node.remove());
  vi.unstubAllGlobals();
});

function render(ui: React.ReactElement): void {
  act(() => {
    root.render(ui);
  });
}

function openDetail(item: FlintItem): void {
  render(<ItemsPanel />);
  act(() => {
    const row = container.querySelector<HTMLElement>('[data-testid="inspector-items-row"]');
    const card = container.querySelector<HTMLElement>('[data-testid="item-needs-you-main"]');
    (row ?? card)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(item.id).toBe(useOrchestrationStore.getState().selectedItemId);
}

describe('ItemsPanel list', () => {
  it('shows an initial-load failure instead of an empty list', () => {
    resetStore([]);
    useOrchestrationStore.setState({ itemsLoaded: false, itemsLoadError: 'host unreachable' });
    render(<ItemsPanel />);
    expect(container.querySelector('[data-testid="inspector-items-load-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="inspector-items-load-error-retry"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="inspector-items-empty"]')).toBeNull();
  });

  it('renders owner/status grouped rows with needs-you cards and no quick create', () => {
    resetStore([
      baseItem({
        id: 'a',
        status: 'planned',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      baseItem({
        id: 'b',
        status: 'needs_you',
        questions: [{ id: 'q', prompt: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }],
      }),
      baseItem({ id: 'd', status: 'in_progress' }),
    ]);
    render(<ItemsPanel />);

    expect(container.querySelectorAll('[data-testid="inspector-items-row"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="item-needs-you-lead"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="item-needs-you-card"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="item-group-working"]')).not.toBeNull();
    const plannedToggle = container.querySelector<HTMLElement>('[data-testid="item-group-toggle-planned"]')!;
    expect(plannedToggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="item-owner-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="item-status-pill"]')).toBeNull();
    expect(container.querySelector('[data-testid="inspector-items-filter-open"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="inspector-items-filter-needs_you"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="inspector-items-new-title"]')).toBeNull();
    expect(container.querySelector('[data-testid="inspector-items-new-submit"]')).toBeNull();
    expect(container.querySelector('[data-testid="inspector-item-detail"]')).toBeNull();
  });

  it('closes an item from the header status menu and disables the composer', async () => {
    const item = baseItem({});
    window.localStorage.setItem(`${STORAGE_PREFIX}items`, JSON.stringify([item]));
    resetStore([item]);
    openDetail(item);

    expect(container.querySelector('[data-testid="item-status-menu"]')).toBeNull();
    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-status-pill"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="item-status-menu"]')).not.toBeNull();

    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-status-menu"] [role="menuitem"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {});

    expect(useOrchestrationStore.getState().items[0].status).toBe('done');
    expect(container.querySelector('[data-testid="item-closed-banner"]')).not.toBeNull();
    const composer = container.querySelector<HTMLElement>('[data-testid="item-reply-composer"]')!;
    expect(composer.getAttribute('data-openbitfun-state')).toContain('closed');
    expect(composer.querySelector('fieldset')!.disabled).toBe(true);
  });

  it('swaps the whole list for the detail pane on row click and returns on back', () => {
    resetStore([baseItem({}), baseItem({ id: 'item-2', number: 2 })]);
    render(<ItemsPanel />);

    act(() => {
      container.querySelector<HTMLElement>('[data-testid="inspector-items-row"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="inspector-item-detail"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="inspector-items-row"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="item-detail-back"]')).not.toBeNull();

    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-detail-back"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(useOrchestrationStore.getState().selectedItemId).toBeNull();
    expect(container.querySelectorAll('[data-testid="inspector-items-row"]')).toHaveLength(2);
    expect(container.querySelector('[data-testid="inspector-item-detail"]')).toBeNull();
  });

  it('steps between items with the stepper buttons', () => {
    resetStore([
      baseItem({}),
      baseItem({ id: 'item-2', number: 2, updatedAt: '2025-12-31T00:00:00.000Z' }),
    ]);
    render(<ItemsPanel />);
    act(() => {
      container.querySelector<HTMLElement>('[data-testid="inspector-items-row"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const next = useOrchestrationStore.getState();
    expect(next.selectedItemId).toBe('item-1');

    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-detail-next"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(useOrchestrationStore.getState().selectedItemId).toBe('item-2');

    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-detail-prev"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(useOrchestrationStore.getState().selectedItemId).toBe('item-1');

    // Alt+ArrowDown / Alt+ArrowUp keyboard stepping and Esc return.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }));
    });
    expect(useOrchestrationStore.getState().selectedItemId).toBe('item-2');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }));
    });
    expect(useOrchestrationStore.getState().selectedItemId).toBe('item-1');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useOrchestrationStore.getState().selectedItemId).toBeNull();
  });

  it('closes the +N link overflow popover on Esc without closing the item detail pane', () => {
    const item = baseItem({
      links: [
        { kind: 'worker', target: 'w-1', label: 'Worker 1', status: 'working' },
        { kind: 'pr', target: 'https://git.local/pr/1', label: 'PR #1', status: 'open' },
        { kind: 'url', target: 'https://docs.local/spec', label: 'Spec' },
      ],
    });
    resetStore([item]);
    openDetail(item);

    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-link-chip-more"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="item-link-chip-popover"]')).not.toBeNull();

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="item-link-chip-popover"]')).toBeNull();
    // Detail pane stays open when Esc dismisses the popover.
    expect(useOrchestrationStore.getState().selectedItemId).toBe('item-1');
  });
});

describe('ItemsPanel detail', () => {
  it('renders the sticky header, chips, and decision card for needs_you items and answers via one click', async () => {
    const questionItem = baseItem({
      status: 'needs_you',
      questions: [{
        id: 'q-1',
        prompt: 'Which database?',
        options: [{ label: 'SQLite', recommended: true }, { label: 'Postgres' }],
      }],
    });
    window.localStorage.setItem(`${STORAGE_PREFIX}items`, JSON.stringify([questionItem]));
    resetStore([questionItem]);
    openDetail(questionItem);

    expect(container.querySelector('[data-testid="item-detail-header"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="item-status-pill"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="item-decision-card"]')).not.toBeNull();

    const recommended = container.querySelector<HTMLElement>('[data-openbitfun-recommended="true"]')!;
    expect(recommended).not.toBeNull();

    act(() => {
      recommended.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {});

    const state = useOrchestrationStore.getState();
    expect(state.items[0].status).toBe('in_progress');
    const events = state.eventsByItem['item-1'] ?? [];
    expect(events.some(event => event.kind === 'answered' && event.body.includes('SQLite'))).toBe(true);
  });

  it('renders worker and PR link chips on the detail header', () => {
    const item = baseItem({
      links: [
        { kind: 'worker', target: 'worker-1', label: 'Fix tests', status: 'working' },
        { kind: 'pr', target: 'https://git.local/pr/9', label: 'PR #9', status: 'open' },
      ],
    });
    resetStore([item]);
    openDetail(item);

    const chips = [...container.querySelectorAll('[data-testid="item-link-chip"]')];
    expect(chips).toHaveLength(2);
    expect(chips[0].textContent).toContain('Fix tests');
    expect(chips[1].textContent).toContain('PR #9');
    expect(container.querySelector('[data-testid="item-link-chips"]')).not.toBeNull();
  });

  it('shows committed events as distinct kinds: comment cards plus muted one-line entries', async () => {
    window.localStorage.setItem(`${STORAGE_PREFIX}itemEvents`, JSON.stringify([
      { id: 'e-1', itemId: 'item-1', seq: 1, kind: 'created', author: 'owner', body: 'Fix the flaky test', createdAt: '2026-01-01T00:01:00.000Z' },
      { id: 'e-2', itemId: 'item-1', seq: 2, kind: 'status_changed', author: 'system', body: 'planned -> in_progress', createdAt: '2026-01-01T00:02:00.000Z' },
      { id: 'e-3', itemId: 'item-1', seq: 3, kind: 'worker_update', author: 'worker', body: 'ran the suite', createdAt: '2026-01-01T00:03:00.000Z' },
      { id: 'e-4', itemId: 'item-1', seq: 4, kind: 'comment', author: 'owner', body: 'looks good so far', createdAt: '2026-01-01T00:04:00.000Z' },
    ]));
    const item = baseItem({});
    resetStore([item]);
    openDetail(item);
    await act(async () => {});

    const rows = [...container.querySelectorAll('[data-testid="item-activity-row"]')];
    expect(rows).toHaveLength(4);
    const commentRows = rows.filter(row => row.className.includes('is-comment'));
    const lineRows = rows.filter(row => row.className.includes('is-line'));
    expect(commentRows).toHaveLength(1);
    expect(lineRows).toHaveLength(3);
    expect(container.querySelector('[data-testid="item-comment-card"]')!.textContent).toContain('looks good so far');
  });
  it('quotes a committed comment into the composer on click', async () => {
    const item = baseItem({});
    window.localStorage.setItem(`${STORAGE_PREFIX}items`, JSON.stringify([item]));
    window.localStorage.setItem(`${STORAGE_PREFIX}itemEvents`, JSON.stringify([
      { id: 'e-4', itemId: 'item-1', seq: 4, kind: 'comment', author: 'owner', body: 'the quoted line', createdAt: '2026-01-01T00:04:00.000Z' },
    ]));
    resetStore([item]);
    openDetail(item);
    await act(async () => {});

    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-comment-card"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="item-reply-quote"]')!.textContent).toContain('the quoted line');

    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-reply-quote-clear"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="item-reply-quote"]')).toBeNull();

    // Re-quote and send: quoted text must be prepended into the posted comment.
    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-comment-card"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="item-reply-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'agreed, shipping now');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-reply-send"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await vi.waitFor(() => {
      const events = useOrchestrationStore.getState().eventsByItem['item-1'] ?? [];
      expect(events.some(event => event.kind === 'comment'
        && event.body.includes('> the quoted line')
        && event.body.includes('agreed, shipping now'))).toBe(true);
    });
    expect(container.querySelector('[data-testid="item-reply-quote"]')).toBeNull();
  });

  it('loads earlier events when the host reports a cursor', async () => {
    window.localStorage.setItem(`${STORAGE_PREFIX}itemEvents`, JSON.stringify([
      { id: 'e-1', itemId: 'item-1', seq: 1, kind: 'created', author: 'owner', body: 'first', createdAt: '2026-01-01T00:01:00.000Z' },
      { id: 'e-2', itemId: 'item-1', seq: 2, kind: 'comment', author: 'owner', body: 'second', createdAt: '2026-01-01T00:02:00.000Z' },
      { id: 'e-3', itemId: 'item-1', seq: 3, kind: 'comment', author: 'owner', body: 'third', createdAt: '2026-01-01T00:03:00.000Z' },
    ]));
    const item = baseItem({});
    resetStore([item]);
    openDetail(item);
    await act(async () => {});

    // The newest-page local fallback has no limit, so inject the cursor state.
    useOrchestrationStore.setState({ hasEarlierEventsByItem: { 'item-1': '2' } });
    await act(async () => {});
    expect(container.querySelector('[data-testid="item-load-earlier"]')).not.toBeNull();

    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-load-earlier"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {});

    const events = useOrchestrationStore.getState().eventsByItem['item-1'];
    expect(events).toHaveLength(3);
    expect(events![0].body).toBe('first');
    // The cursor is consumed: no earlier page remains for a 3-event log.
    expect(container.querySelector('[data-testid="item-load-earlier"]')).toBeNull();
  });
});

describe('ItemsPanel composer + optimistic pending comments', () => {
  it('sends a targeted reply that lands as an owner comment', async () => {
    const item = baseItem({});
    window.localStorage.setItem(`${STORAGE_PREFIX}items`, JSON.stringify([item]));
    resetStore([item]);
    openDetail(item);
    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="item-reply-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'please also update the changelog');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-reply-send"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // The optimistic row exists before any await.
    expect(container.querySelector('[data-testid="item-activity-pending"]')).not.toBeNull();
    // Delivery is a detached async chain; wait for the reconciliation signal.
    await vi.waitFor(() => {
      expect(getPendingComments('item-1')).toHaveLength(0);
    });
    const events = useOrchestrationStore.getState().eventsByItem['item-1'] ?? [];
    expect(events.some(event => event.kind === 'comment' && event.author === 'owner'
      && event.body.includes('changelog'))).toBe(true);
    expect(container.querySelector('[data-testid="item-activity-pending"]')).toBeNull();
  });

  it('renders an optimistic pending row immediately, then reconciles it away', async () => {
    const item = baseItem({});
    window.localStorage.setItem(`${STORAGE_PREFIX}items`, JSON.stringify([item]));
    resetStore([item]);
    openDetail(item);

    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="item-reply-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'in-flight reply');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-reply-send"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // The optimistic row exists before any await.
    expect(container.querySelector('[data-testid="item-activity-pending"]')).not.toBeNull();

    await vi.waitFor(() => {
      const events = useOrchestrationStore.getState().eventsByItem['item-1'] ?? [];
      expect(events.some(event => event.kind === 'comment' && event.body === 'in-flight reply')).toBe(true);
    });
    expect(container.querySelector('[data-testid="item-activity-pending"]')).toBeNull();
  });

  it('shows a failed pending row with retry/discard and discards it', async () => {
    // A question that no longer exists makes the local comment write throw,
    // which is the deterministic failure shape of the FIFO deliverer.
    const item = baseItem({
      status: 'needs_you',
      questions: [{ id: 'q-1', prompt: 'Which database?', options: [{ label: 'SQLite' }] }],
    });
    resetStore([item]);
    openDetail(item);

    act(() => {
      void useOrchestrationStore.getState().commentItem('item-1', 'Choose Postgres', 'owner', { questionId: 'q-gone' });
    });
    await act(async () => {});

    const failedRow = container.querySelector('[data-testid="item-activity-pending"]');
    expect(failedRow).not.toBeNull();
    expect(failedRow!.getAttribute('data-openbitfun-state')).toBe('failed');
    expect(container.querySelector('[data-testid="item-pending-retry"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="item-pending-discard"]')).not.toBeNull();

    act(() => {
      container.querySelector<HTMLElement>('[data-testid="item-pending-discard"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="item-activity-pending"]')).toBeNull();
  });
});

describe('BackgroundWorkerBar', () => {
  beforeEach(() => {
    ensureOverlayHost();
    useOrchestrationStore.setState({ workers: [], workersLoaded: false, workersLoadError: null });
    useSuperAgentStore.setState({ overview: null });
  });

  it('renders nothing without workers', () => {
    useOrchestrationStore.setState({ workers: [] });
    render(<BackgroundWorkerBar />);
    expect(container.querySelector('[data-testid="background-worker-bar"]')).toBeNull();
  });

  it('shows a collapsed pill and expands to a popover with steer and stop', async () => {
    useOrchestrationStore.setState({
      workers: [{
        id: 'worker-1',
        title: 'Run the flint',
        status: 'working',
        lastReport: 'working on it',
        startedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        itemId: null,
      }],
    });
    // Mount-time loadWorkers() reloads from the local fallback; seed storage so
    // the reload keeps the worker instead of emptying the bar.
    window.localStorage.setItem(`${STORAGE_PREFIX}workers`, JSON.stringify(
      useOrchestrationStore.getState().workers,
    ));
    render(<BackgroundWorkerBar />);
    await act(async () => {});

    expect(container.querySelector('[data-testid="background-worker-pill"]')).not.toBeNull();
    act(() => {
      container.querySelector<HTMLElement>('[data-testid="background-worker-pill"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const input = container.querySelector<HTMLInputElement>('[data-testid="worker-steer-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'focus on flaky ones');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await act(async () => {});
    expect(useOrchestrationStore.getState().workers[0].lastReport).toBe('focus on flaky ones');

    // Stop it.
    act(() => {
      document.querySelector<HTMLElement>('[data-testid="worker-stop-btn"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {});
    expect(useOrchestrationStore.getState().workers[0].status).toBe('stopped');
  });

  it('keeps the steer draft when the worker rejects the instruction', async () => {
    window.localStorage.setItem(`${STORAGE_PREFIX}workers`, JSON.stringify([{
      id: 'worker-1', title: 'Run the flint', status: 'working',
      startedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    }]));
    const steer = vi.spyOn(orchestrationApi, 'workerSteer').mockResolvedValueOnce(false);
    try {
      render(<BackgroundWorkerBar />);
      await act(async () => {});
      act(() => container.querySelector<HTMLButtonElement>('[data-testid="background-worker-pill"]')!.click());
      const input = container.querySelector<HTMLInputElement>('[data-testid="worker-steer-input"]')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      act(() => {
        setter.call(input, 'review the failed test');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
      expect(steer).toHaveBeenCalledWith({ workerId: 'worker-1', content: 'review the failed test' });
      expect(input.value).toBe('review the failed test');
      expect(notificationService.error).toHaveBeenCalledWith(createTestI18nT('components')('workerBar.steerFailed'));
    } finally {
      steer.mockRestore();
    }
  });

  it('shows one active delegation and opens its exact receiving session instead of the live duplicate', async () => {
    const delegation = {
      delegationId: 'dlg_1', missionId: 'mission-1', targetAssistantId: 'assistant-1',
      targetWorkspaceId: 'assistant-workspace', projectWorkspaceId: 'project-workspace', sessionId: 'receiving-session',
      title: 'Delegated inspection', summary: 'Review the project', status: 'running' as const,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    };
    window.localStorage.setItem(`${STORAGE_PREFIX}workers`, JSON.stringify([{
      id: 'dlg_1', title: 'Live duplicate', status: 'working', sessionId: 'older-session',
      startedAt: delegation.createdAt, updatedAt: delegation.updatedAt,
    }]));
    const overview = vi.spyOn(superAgentApi, 'overview').mockResolvedValue({ ...await superAgentApi.overview(), delegations: [delegation] });
    try {
      render(<BackgroundWorkerBar />);
      await act(async () => {});
      act(() => container.querySelector<HTMLButtonElement>('[data-testid="background-worker-pill"]')!.click());
      expect(container.querySelector('.openbitfun-worker-bar__count')?.textContent).toBe('1');
      expect(container.querySelectorAll('[data-testid="background-worker-row"]')).toHaveLength(1);
      expect(container.querySelector('[data-testid="worker-steer-input"]')).toBeNull();
      expect(container.querySelector('[data-testid="worker-stop-btn"]')).toBeNull();
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="worker-open-session"]')!.click());
      expect(openBackgroundWorkerSession).toHaveBeenCalledWith('receiving-session', 'assistant-workspace');
    } finally {
      overview.mockRestore();
    }
  });
});
