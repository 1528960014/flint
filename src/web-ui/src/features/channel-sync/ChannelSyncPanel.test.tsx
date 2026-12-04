import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const i18n = vi.hoisted(() => ({
  t: (key: string) => key,
  formatNumber: (value: number) => String(value),
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => i18n,
}));

vi.mock('./channelSyncApi', () => ({
  listChannelSyncTargets: vi.fn(),
  fetchChannelModels: vi.fn(),
  testChannelConnection: vi.fn(),
  previewChannelSync: vi.fn(),
  applyChannelSync: vi.fn(),
}));

vi.mock('@openbitfun/ui', () => ({
  Alert: ({
    title,
    message,
    tone: _tone,
    ...props
  }: React.HTMLAttributes<HTMLDivElement> & {
    title?: React.ReactNode;
    message?: React.ReactNode;
    tone?: string;
  }) => (
    <div role="alert" {...props}>
      <strong>{title}</strong>
      <span>{message}</span>
    </div>
  ),
  Button: ({
    children,
    loading: _loading,
    variant: _variant,
    size: _size,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    loading?: boolean;
    variant?: string;
    size?: string;
  }) => <button type="button" {...props}>{children}</button>,
  Checkbox: ({
    checked,
    description,
    label,
    onCheckedChange,
    ...props
  }: Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange'> & {
    description?: React.ReactNode;
    label?: React.ReactNode;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <label>
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onCheckedChange?.(event.currentTarget.checked)}
        {...props}
      />
      <span>{label}</span>
      <span>{description}</span>
    </label>
  ),
  Input: ({
    invalid: _invalid,
    onValueChange,
    value,
    ...props
  }: Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange'> & {
    invalid?: boolean;
    onValueChange?: (value: string) => void;
  }) => (
    <input
      value={value ?? ''}
      onChange={(event) => onValueChange?.(event.currentTarget.value)}
      onInput={(event) => onValueChange?.(event.currentTarget.value)}
      {...props}
    />
  ),
  Select: ({
    onValueChange,
    options = [],
    value,
    ...props
  }: React.SelectHTMLAttributes<HTMLSelectElement> & {
    onValueChange?: (value: string) => void;
    options?: Array<{ label: string; value: string }>;
  }) => (
    <select
      value={value === undefined ? '' : String(value)}
      onChange={(event) => onValueChange?.(event.currentTarget.value)}
      {...props}
    >
      {options.map(option => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
  StatusPill: ({
    children,
    tone: _tone,
    shape: _shape,
    ...props
  }: React.HTMLAttributes<HTMLSpanElement> & {
    tone?: string;
    shape?: string;
  }) => <span {...props}>{children}</span>,
}));

import {
  applyChannelSync,
  fetchChannelModels,
  listChannelSyncTargets,
  previewChannelSync,
  testChannelConnection,
} from './channelSyncApi';
import ChannelSyncPanel from './ChannelSyncPanel';
import type { SyncTargetStatus } from './types';

const listMock = vi.mocked(listChannelSyncTargets);
const fetchMock = vi.mocked(fetchChannelModels);
const testMock = vi.mocked(testChannelConnection);
const previewMock = vi.mocked(previewChannelSync);
const applyMock = vi.mocked(applyChannelSync);

const TARGETS: SyncTargetStatus[] = [
  { id: 'flint', filePath: null, format: 'flint-config', available: true, availability: 'ready' },
  { id: 'omp', filePath: '~/.omp/agent/models.yml', format: 'yaml', available: true, availability: 'ready' },
  { id: 'codex', filePath: '~/.codex/config.toml', format: 'toml', available: true, availability: 'ready' },
  { id: 'opencode', filePath: '~/.config/opencode/opencode.json', format: 'json', available: true, availability: 'ready' },
  { id: 'claude-code', filePath: '~/.flint/claude-code/acme/settings.json', format: 'json', available: true, availability: 'ready' },
];

const API_KEY = 'sk-panel-super-secret';

function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

async function renderPanel(): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<ChannelSyncPanel />);
    await flush();
  });
  return { container, root };
}

function button(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button'))
    .find(candidate => candidate.textContent === label);
}

function fillInput(input: HTMLInputElement | null, value: string, window: Window & typeof globalThis): void {
  if (!input) throw new Error('input not found');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
}

async function fillChannel(container: HTMLElement, window: Window & typeof globalThis): Promise<void> {
  await act(async () => {
    fillInput(
      container.querySelector<HTMLInputElement>('input[placeholder="channelSync.placeholders.name"]'),
      'Acme',
      window,
    );
    fillInput(
      container.querySelector<HTMLInputElement>('input[placeholder="channelSync.placeholders.baseUrl"]'),
      'https://api.acme.test/v1',
      window,
    );
    fillInput(
      container.querySelector<HTMLInputElement>('input[placeholder="channelSync.placeholders.apiKey"]'),
      API_KEY,
      window,
    );
    await flush();
  });
}

let JSDOMCtor: (new (
  html?: string,
  options?: { pretendToBeVisual?: boolean; url?: string },
) => { window: Window & typeof globalThis }) | null = null;

try {
  const jsdom = await import('jsdom');
  JSDOMCtor = jsdom.JSDOM as typeof JSDOMCtor;
} catch {
  JSDOMCtor = null;
}

const describeWithJsdom = JSDOMCtor ? describe : describe.skip;

describeWithJsdom('ChannelSyncPanel', () => {
  let dom: { window: Window & typeof globalThis };
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    listMock.mockResolvedValue({ status: 'ok', data: TARGETS });

    dom = new JSDOMCtor!('<!doctype html><html><body></body></html>', {
      pretendToBeVisual: true,
      url: 'http://localhost',
    });
    const { window } = dom;
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', window.document);
    vi.stubGlobal('navigator', window.navigator);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('HTMLInputElement', window.HTMLInputElement);
    vi.stubGlobal('Event', window.Event);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  async function mount(): Promise<void> {
    ({ container, root } = await renderPanel());
  }

  it('surfaces a backend-pending host as a warning without inventing targets', async () => {
    listMock.mockResolvedValue({
      status: 'backend_pending',
      message: 'missing command',
      fallback: TARGETS.map(target => ({ ...target, available: false, availability: 'host-unavailable' })),
    });

    await mount();

    expect(container.querySelector('[role="alert"]')?.textContent)
      .toContain('channelSync.notices.backendPendingTitle');
    expect(container.textContent).toContain('channelSync.targets.omp');
  });

  it('keeps the key masked until explicitly revealed', async () => {
    await mount();

    const keyInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="channelSync.placeholders.apiKey"]',
    );
    expect(keyInput?.type).toBe('password');
    expect(keyInput?.value).toBe('');

    await act(async () => {
      button(container, 'channelSync.actions.revealKey')?.dispatchEvent(
        new dom.window.Event('click', { bubbles: true }),
      );
    });

    expect(container.querySelector<HTMLInputElement>(
      'input[placeholder="channelSync.placeholders.apiKey"]',
    )?.type).toBe('text');
  });

  it('fetches models with the entered channel and selects them', async () => {
    fetchMock.mockResolvedValue({
      status: 'ok',
      data: [
        { id: 'acme-chat', displayName: 'Acme Chat' },
        { id: 'acme-reason' },
      ],
    });

    await mount();
    await fillChannel(container, dom.window);

    await act(async () => {
      button(container, 'channelSync.actions.fetchModels')?.dispatchEvent(
        new dom.window.Event('click', { bubbles: true }),
      );
      await flush();
    });

    expect(fetchMock).toHaveBeenCalledWith({
      id: '',
      name: 'Acme',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.acme.test/v1',
      apiKey: API_KEY,
    });
    expect(container.textContent).toContain('acme-chat');
    expect(container.textContent).toContain('channelSync.models.selected');
  });

  it('tests connectivity and reports latency', async () => {
    testMock.mockResolvedValue({
      status: 'ok',
      data: { ok: true, latencyMs: 42 },
    });

    await mount();
    await fillChannel(container, dom.window);

    await act(async () => {
      button(container, 'channelSync.actions.testConnection')?.dispatchEvent(
        new dom.window.Event('click', { bubbles: true }),
      );
      await flush();
    });

    expect(testMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Acme', apiKey: API_KEY }),
      undefined,
    );
    expect(container.textContent).toContain('channelSync.status.connected');
  });

  it('shows backend-pending when preview is unavailable and never leaks the key', async () => {
    fetchMock.mockResolvedValue({ status: 'ok', data: [{ id: 'acme-chat' }] });
    previewMock.mockResolvedValue({ status: 'backend_pending', message: 'missing command' });

    await mount();
    await fillChannel(container, dom.window);

    await act(async () => {
      button(container, 'channelSync.actions.fetchModels')?.dispatchEvent(
        new dom.window.Event('click', { bubbles: true }),
      );
      await flush();
    });
    await act(async () => {
      button(container, 'channelSync.actions.preview')?.dispatchEvent(
        new dom.window.Event('click', { bubbles: true }),
      );
      await flush();
    });

    expect(previewMock).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: API_KEY }),
      ['acme-chat'],
      ['flint', 'omp', 'codex', 'opencode', 'claude-code'],
    );
    expect(container.querySelector('[role="alert"]')?.textContent)
      .toContain('channelSync.notices.backendPendingTitle');
    expect(container.textContent).not.toContain(API_KEY);
  });

  it('previews and applies a changed target', async () => {
    fetchMock.mockResolvedValue({ status: 'ok', data: [{ id: 'acme-chat' }] });
    previewMock.mockResolvedValue({
      status: 'ok',
      data: [{
        targetId: 'omp',
        filePath: '~/.omp/agent/models.yml',
        format: 'yaml',
        changed: true,
        redactedBefore: 'providers: {}',
        redactedAfter: 'providers:\n  acme: {}',
        warnings: [],
      }],
    });
    applyMock.mockResolvedValue({
      status: 'ok',
      data: {
        applied: [{ targetId: 'omp', filePath: '~/.omp/agent/models.yml', backupPath: 'models.yml.bak' }],
        partialFailures: [],
      },
    });

    await mount();
    await fillChannel(container, dom.window);

    await act(async () => {
      button(container, 'channelSync.actions.fetchModels')?.dispatchEvent(
        new dom.window.Event('click', { bubbles: true }),
      );
      await flush();
    });
    await act(async () => {
      button(container, 'channelSync.actions.preview')?.dispatchEvent(
        new dom.window.Event('click', { bubbles: true }),
      );
      await flush();
    });

    expect(container.textContent).toContain('channelSync.preview.changed');
    expect(container.querySelector('[data-openbitfun-part="diff"]')?.textContent)
      .toContain('+  acme');

    await act(async () => {
      button(container, 'channelSync.actions.apply')?.dispatchEvent(
        new dom.window.Event('click', { bubbles: true }),
      );
      await flush();
    });

    expect(applyMock).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: API_KEY }),
      ['acme-chat'],
      ['omp'],
    );
    expect(container.textContent).toContain('channelSync.applied.title');
    expect(container.textContent).not.toContain(API_KEY);
  });
});
