// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RewindConfirmDialog } from './RewindConfirmDialog';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) => (
      options ? `${key}:${JSON.stringify(options)}` : key
    ),
  }),
}));

vi.mock('@openbitfun/ui', () => ({
  Dialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) => (
    open ? <div role="dialog">{children}</div> : null
  ),
  DialogHeader: ({ children }: { children?: React.ReactNode }) => <header>{children}</header>,
  DialogHeading: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: React.ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children?: React.ReactNode }) => <p>{children}</p>,
  DialogClose: ({ 'aria-label': ariaLabel, disabled }: { 'aria-label'?: string; disabled?: boolean }) => (
    <button type="button" aria-label={ariaLabel} disabled={disabled} />
  ),
  DialogBody: ({ children }: { children?: React.ReactNode }) => <main>{children}</main>,
  DialogFooter: ({ children }: { children?: React.ReactNode }) => <footer>{children}</footer>,
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => <button type="button" onClick={onClick} disabled={disabled}>{children}</button>,
  Radio: ({
    name,
    value,
    label,
    description,
    checked,
    disabled,
    onCheckedChange,
  }: {
    name: string;
    value: string;
    label?: React.ReactNode;
    description?: React.ReactNode;
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <label>
      <input
        type="radio"
        name={name}
        value={value}
        checked={checked}
        disabled={disabled}
        onChange={() => onCheckedChange?.(true)}
      />
      <span>{label}</span>
      <span data-test-description>{description}</span>
    </label>
  ),
}));

const checkpoint = {
  checkpointId: 'cp-2',
  sessionId: 'session-1',
  turnId: 'turn-2',
  turnIndex: 1,
  boundary: 'before_turn' as const,
  capturedAtMs: 1,
  quality: 'exact' as const,
};

let root: Root | null = null;

function renderDialog(overrides: Partial<React.ComponentProps<typeof RewindConfirmDialog>> = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const onConfirm = vi.fn();
  const onClose = vi.fn();
  act(() => {
    root?.render(
      <RewindConfirmDialog
        open
        turnOrdinal={2}
        turnsToRemove={3}
        checkpoint={checkpoint}
        conversationScopeSupported={false}
        busy={false}
        error={null}
        onClose={onClose}
        onConfirm={onConfirm}
        {...overrides}
      />,
    );
  });
  return { host, onConfirm, onClose };
}

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  document.body.replaceChildren();
});

describe('RewindConfirmDialog', () => {
  it('defaults to conversation plus workspace and states the destructive boundary', () => {
    const { host } = renderDialog();
    const workspaceRadio = host.querySelector<HTMLInputElement>('input[value="conversationAndWorkspace"]');
    const conversationRadio = host.querySelector<HTMLInputElement>('input[value="conversation"]');

    expect(workspaceRadio?.checked).toBe(true);
    expect(conversationRadio?.disabled).toBe(true);
    expect(host.textContent).toContain('turnCheckpoint.dialogTitle');
    expect(host.textContent).toContain('"count":3');
    expect(host.textContent).toContain('turnCheckpoint.scopeConversationOnlyUnsupported');
    expect(host.textContent).toContain('turnCheckpoint.qualityExact');
    expect(host.textContent).toContain('turnCheckpoint.safetyBody');
  });

  it('offers conversation-only scope only when the host advertises it and confirms that scope', () => {
    const { host, onConfirm } = renderDialog({ conversationScopeSupported: true });
    const conversationRadio = host.querySelector<HTMLInputElement>('input[value="conversation"]');
    expect(conversationRadio?.disabled).toBe(false);

    act(() => {
      conversationRadio?.click();
    });
    expect(conversationRadio?.checked).toBe(true);

    const confirm = Array.from(host.querySelectorAll('button'))
      .find(button => button.textContent === 'turnCheckpoint.confirm');
    act(() => confirm?.click());

    expect(onConfirm).toHaveBeenCalledWith('conversation');
  });

  it('shows the host error and keeps the dialog open while busy', () => {
    const { host } = renderDialog({ error: 'unknown outcome', busy: true });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('unknown outcome');
    const close = host.querySelector<HTMLButtonElement>('button[aria-label="turnCheckpoint.cancel"]');
    expect(close?.disabled).toBe(true);
  });
});
