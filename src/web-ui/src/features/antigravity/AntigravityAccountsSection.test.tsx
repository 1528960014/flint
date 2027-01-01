/**
 * @vitest-environment jsdom
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AntigravityAccountsSection } from './AntigravityAccountsSection';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const storeMocks = vi.hoisted(() => ({
  state: {
    snapshot: null as unknown,
    signIn: null as unknown,
    errorCode: null as string | null,
    refreshing: false,
    refreshingUsageAccountId: null as string | null,
    switchingAccountId: null as string | null,
    pendingAccountId: null as string | null,
  },
  initialize: vi.fn(),
  refresh: vi.fn().mockResolvedValue(undefined),
  refreshAccountUsage: vi.fn().mockResolvedValue(null),
  retry: vi.fn().mockResolvedValue(undefined),
  switchAccount: vi.fn().mockResolvedValue(true),
  removeAccount: vi.fn().mockResolvedValue(true),
  setApiKey: vi.fn().mockResolvedValue(true),
  startSignIn: vi.fn().mockResolvedValue(true),
  completeSignIn: vi.fn().mockResolvedValue(true),
  cancelSignIn: vi.fn().mockResolvedValue(undefined),
  dismissSignIn: vi.fn(),
}));

vi.mock('./useAntigravityAuthStore', () => ({
  useAntigravityAuthStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      ...storeMocks.state,
      initialize: storeMocks.initialize,
      refresh: storeMocks.refresh,
      refreshAccountUsage: storeMocks.refreshAccountUsage,
      retry: storeMocks.retry,
      switchAccount: storeMocks.switchAccount,
      removeAccount: storeMocks.removeAccount,
      setApiKey: storeMocks.setApiKey,
      startSignIn: storeMocks.startSignIn,
      completeSignIn: storeMocks.completeSignIn,
      cancelSignIn: storeMocks.cancelSignIn,
      dismissSignIn: storeMocks.dismissSignIn,
    }),
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options?.version ? `${key}:${options.version}` : key,
    formatDate: (date: Date) => date.toISOString().slice(0, 10),
  }),
}));

vi.mock('@openbitfun/ui', () => ({
  Alert: ({ message, description }: { message?: React.ReactNode; description?: React.ReactNode }) => (
    <div data-testid="alert">{message}{description}</div>
  ),
  Button: ({
    children,
    disabled,
    loading,
    onClick,
    title,
    type = 'button',
    'data-testid': testId,
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { loading?: boolean; 'data-testid'?: string }) => (
    <button type={type} disabled={disabled || loading} title={title} data-testid={testId} onClick={onClick}>
      {children}
    </button>
  ),
  IconButton: ({
    disabled,
    onClick,
    'aria-label': ariaLabel,
    icon,
  }: {
    disabled?: boolean;
    onClick?: () => void;
    'aria-label'?: string;
    icon?: React.ReactNode;
  }) => (
    <button type="button" disabled={disabled} aria-label={ariaLabel} onClick={onClick}>
      {icon}
    </button>
  ),
  FormSection: ({
    title,
    description,
    actions,
    children,
  }: {
    title?: React.ReactNode;
    description?: React.ReactNode;
    actions?: React.ReactNode;
    children?: React.ReactNode;
  }) => (
    <section>
      <h3>{title}</h3>
      <p>{description}</p>
      {actions}
      {children}
    </section>
  ),
  Input: ({
    value,
    onValueChange,
    placeholder,
    type,
  }: {
    value?: string;
    onValueChange?: (value: string) => void;
    placeholder?: string;
    type?: string;
  }) => (
    <input
      type={type}
      value={value}
      placeholder={placeholder}
      onChange={event => onValueChange?.(event.currentTarget.value)}
    />
  ),
  Select: ({
    value,
    options,
    disabled,
    onValueChange,
    'aria-label': ariaLabel,
    'data-testid': testId,
  }: {
    value?: string;
    options: Array<{ value: string; label: string }>;
    disabled?: boolean;
    onValueChange?: (value: string) => void;
    'aria-label'?: string;
    'data-testid'?: string;
  }) => (
    <select
      value={value}
      disabled={disabled}
      aria-label={ariaLabel}
      data-testid={testId}
      onChange={event => onValueChange?.(event.currentTarget.value)}
    >
      {options.map(option => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
  Spinner: () => <span data-testid="spinner" />,
  StatusPill: ({ children, tone }: { children: React.ReactNode; tone?: string }) => (
    <span data-tone={tone}>{children}</span>
  ),
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

function setSnapshot(snapshot: unknown): void {
  storeMocks.state.snapshot = snapshot;
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button'))
    .find(button => button.textContent?.trim() === label);
}

describe('AntigravityAccountsSection', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    storeMocks.state.signIn = null;
    storeMocks.state.errorCode = null;
    storeMocks.state.refreshing = false;
    storeMocks.state.refreshingUsageAccountId = null;
    storeMocks.state.switchingAccountId = null;
    storeMocks.state.pendingAccountId = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('shows Google account emails cleanly without mixing API key/Vertex rows, and supports switch/remove', async () => {
    setSnapshot({
      status: 'signed_in',
      accounts: [
        {
          id: 'account-a',
          email: 'alice@example.com',
          displayName: 'antigravity.legacyPlaceholder',
          authKind: 'google_oauth',
          geminiDir: '/home/user/.antigravity/a',
          active: true,
          lastVerifiedAt: '2026-11-28T10:00:00.000Z',
        },
        {
          id: 'account-b',
          email: 'bob@example.com',
          displayName: 'Bob',
          authKind: 'google_oauth',
          geminiDir: null,
          active: false,
          lastVerifiedAt: 'not-a-date',
        },
        {
          id: 'account-vertex',
          email: null,
          displayName: 'Vertex ADC',
          authKind: 'vertex',
          geminiDir: null,
          active: false,
          lastVerifiedAt: null,
        },
      ],
      activeAccountId: 'account-a',
      backendAvailable: true,
      checkedAt: '2026-11-29T10:00:00.000Z',
      cliVersion: '0.4.2',
    });

    await act(async () => root.render(<AntigravityAccountsSection />));

    expect(container.querySelector('[data-testid="antigravity-unified-card"]')).not.toBeNull();
    expect(container.textContent).toContain('antigravity.title');
    expect(container.textContent).toContain('antigravity.status.signedIn');
    expect(container.textContent).toContain('antigravity.cliVersion:0.4.2');
    expect(container.textContent).toContain('alice@example.com');
    expect(container.textContent).toContain('bob@example.com');
    expect(container.textContent).not.toContain('Vertex ADC');
    expect(container.textContent).not.toContain('antigravity.legacyPlaceholder');
    expect(container.textContent).toContain('antigravity.active');
    expect(container.textContent).not.toContain('Invalid Date');

    // Active row does not show remove; inactive row has Switch + Remove.
    const switchButton = findButton(container, 'antigravity.switch');
    expect(switchButton).toBeDefined();
    await act(async () => switchButton!.click());
    expect(storeMocks.switchAccount).toHaveBeenCalledWith('account-b');

    const removeButton = findButton(container, 'antigravity.remove');
    expect(removeButton).toBeDefined();
    await act(async () => removeButton!.click());
    const confirmButton = findButton(container, 'antigravity.confirmRemove');
    expect(confirmButton).toBeDefined();
    await act(async () => confirmButton!.click());
    expect(storeMocks.removeAccount).toHaveBeenCalledWith('account-b');

    // Add account button starts Google OAuth add_account intent.
    const addBtn = container.querySelector<HTMLButtonElement>('[data-testid="antigravity-add-account-btn"]')!;
    await act(async () => addBtn.click());
    expect(storeMocks.startSignIn).toHaveBeenCalledWith({ intent: 'add_account' });
  });

  it('switches cleanly between Google account, Gemini API key, and gcloud ADC inside the unified card', async () => {
    setSnapshot({
      status: 'signed_in',
      accounts: [
        {
          id: 'account-a',
          email: 'alice@example.com',
          displayName: null,
          authKind: 'google_oauth',
          geminiDir: null,
          active: true,
          lastVerifiedAt: null,
        },
      ],
      activeAccountId: 'account-a',
      backendAvailable: true,
      checkedAt: '2026-11-29T10:00:00.000Z',
    });

    await act(async () => root.render(<AntigravityAccountsSection />));

    const googleTab = container.querySelector<HTMLButtonElement>('[data-testid="antigravity-method-google_oauth"]')!;
    const apiKeyTab = container.querySelector<HTMLButtonElement>('[data-testid="antigravity-method-api_key"]')!;
    const vertexTab = container.querySelector<HTMLButtonElement>('[data-testid="antigravity-method-vertex"]')!;
    expect(googleTab.getAttribute('aria-selected')).toBe('true');

    await act(async () => apiKeyTab.click());
    expect(apiKeyTab.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-testid="antigravity-api-key-form"]')).not.toBeNull();
    expect(container.textContent).not.toContain('alice@example.com');

    await act(async () => vertexTab.click());
    expect(vertexTab.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-testid="antigravity-adc-panel"]')).not.toBeNull();
    expect(container.textContent).toContain('antigravity.adc.notDetected');
  });

  it('renders quota progress bars with reset countdown and inline probe trigger for accounts without cache', async () => {
    const futureReset = new Date(Date.now() + 90 * 60_000).toISOString();
    setSnapshot({
      status: 'signed_in',
      accounts: [
        {
          id: 'account-with-quota',
          email: 'quota@example.com',
          displayName: null,
          authKind: 'google_oauth',
          geminiDir: null,
          active: true,
          lastVerifiedAt: null,
          usage: {
            status: 'ok',
            accountId: 'account-with-quota',
            checkedAt: new Date().toISOString(),
            cached: true,
            groups: [
              {
                name: 'Gemini',
                buckets: [
                  { id: 'g-5h', name: '5h', window: '5h', remainingPercent: 82, usedPercent: 18, resetsAt: futureReset },
                  { id: 'g-7d', name: 'weekly', window: 'weekly', remainingPercent: 64, usedPercent: 36 },
                ],
              },
            ],
          },
        },
        {
          id: 'account-empty-quota',
          email: 'nocache@example.com',
          displayName: null,
          authKind: 'google_oauth',
          geminiDir: null,
          active: false,
          lastVerifiedAt: null,
        },
      ],
      activeAccountId: 'account-with-quota',
      backendAvailable: true,
      checkedAt: new Date().toISOString(),
    });

    await act(async () => root.render(<AntigravityAccountsSection />));

    const bars = container.querySelectorAll('[role="progressbar"]');
    expect(bars.length).toBe(2);
    expect(container.textContent).toContain('82%');
    expect(container.textContent).toContain('64%');
    expect(container.textContent).toContain('后重置');

    const probeBtn = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent?.includes('antigravity.probeUsageNow'),
    );
    expect(probeBtn).toBeDefined();
    await act(async () => probeBtn!.click());
    expect(storeMocks.refreshAccountUsage).toHaveBeenCalledWith('account-empty-quota', { force: true });
  });

  it('opens on active ADC without a Vertex account row and uses the current probe result', async () => {
    const snapshot = {
      status: 'signed_in',
      accounts: [],
      activeAccountId: 'vertex-adc',
      authKind: 'vertex',
      adcAvailable: true,
      backendAvailable: true,
      checkedAt: '2026-11-29T10:00:00.000Z',
    };
    setSnapshot(snapshot);
    await act(async () => root.render(<AntigravityAccountsSection />));

    const vertexTab = container.querySelector<HTMLButtonElement>('[data-testid="antigravity-method-vertex"]')!;
    const adcPanel = container.querySelector('[data-testid="antigravity-adc-panel"]')!;
    expect(vertexTab.getAttribute('aria-selected')).toBe('true');
    expect(adcPanel.textContent).toContain('antigravity.adc.detected');

    setSnapshot({ ...snapshot, adcAvailable: false });
    await act(async () => root.render(<AntigravityAccountsSection />));
    expect(adcPanel.textContent).toContain('antigravity.adc.notDetected');
  });

  it('disables account actions and offers retry when the host is unavailable', async () => {
    setSnapshot({
      status: 'unavailable',
      accounts: [],
      activeAccountId: null,
      backendAvailable: false,
      checkedAt: '2026-11-29T10:00:00.000Z',
      error: 'antigravity.backend_unavailable',
    });
    storeMocks.state.errorCode = 'antigravity.backend_unavailable';

    await act(async () => root.render(<AntigravityAccountsSection />));

    expect(container.textContent).toContain('antigravity.unavailable');
    expect(container.textContent).toContain('antigravity.unavailableDescription');
    const refreshBtn = container.querySelector<HTMLButtonElement>('button[aria-label="antigravity.refresh"]');
    expect(refreshBtn?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="antigravity-api-key-form"]')).toBeNull();

    await act(async () => findButton(container, 'antigravity.retry')!.click());
    expect(storeMocks.retry).toHaveBeenCalledTimes(1);
  });
});
