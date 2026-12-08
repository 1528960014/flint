/**
 * @vitest-environment jsdom
 */
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AntigravityAuthRecoveryCard } from './AntigravityAuthRecoveryCard';
import {
  resetAntigravityAuthStoreForTests,
  useAntigravityAuthStore,
} from './useAntigravityAuthStore';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/infrastructure/runtime', () => ({
  isDesktopRuntime: () => true,
  isTauriRuntime: () => true,
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    formatDate: (date: Date) => date.toISOString(),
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
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { loading?: boolean }) => (
    <button type="button" disabled={disabled || loading} onClick={onClick}>{children}</button>
  ),
  Select: ({
    options,
    placeholder,
  }: {
    options: readonly { value: string; label: string }[];
    placeholder?: string;
  }) => (
    <select aria-label={placeholder}>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
  Spinner: () => <span data-testid="spinner" />,
  Input: ({
    value,
    onValueChange,
    placeholder,
  }: {
    value?: string;
    onValueChange?: (value: string) => void;
    placeholder?: string;
  }) => (
    <input
      value={value}
      placeholder={placeholder}
      onChange={event => onValueChange?.(event.currentTarget.value)}
    />
  ),
}));

function findButton(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button'))
    .find(button => button.textContent === label);
}

describe('AntigravityAuthRecoveryCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetAntigravityAuthStoreForTests();
    useAntigravityAuthStore.setState({
      initialized: true,
      signIn: null,
      recoveryDismissed: false,
      errorCode: null,
      snapshot: {
        status: 'expired',
        accounts: [],
        activeAccountId: null,
        backendAvailable: true,
        checkedAt: '2026-11-29T10:00:00.000Z',
      },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('renders only for the Antigravity agent and offers recovery', async () => {
    await act(async () => {
      root.render(<AntigravityAuthRecoveryCard agentType="acp:opencode" />);
    });
    expect(container.querySelector('.openbitfun-antigravity-recovery')).toBeNull();

    await act(async () => {
      root.render(<AntigravityAuthRecoveryCard agentType="acp:antigravity" />);
    });
    expect(container.querySelector('.openbitfun-antigravity-recovery')).not.toBeNull();
    expect(container.textContent).toContain('antigravityRecovery.expiredTitle');
    expect(container.textContent).toContain('antigravityRecovery.expiredDescription');
  });

  it('dismisses without touching a nearby composer draft', async () => {
    function Harness() {
      const [draft, setDraft] = useState('keep this draft');
      return (
        <>
          <textarea value={draft} onChange={event => setDraft(event.currentTarget.value)} />
          <AntigravityAuthRecoveryCard agentType="acp:antigravity" />
        </>
      );
    }

    await act(async () => root.render(<Harness />));
    const dismiss = findButton(container, 'antigravityRecovery.dismiss');
    expect(dismiss).toBeDefined();

    await act(async () => dismiss!.click());

    expect(container.querySelector('.openbitfun-antigravity-recovery')).toBeNull();
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('keep this draft');
  });
});
