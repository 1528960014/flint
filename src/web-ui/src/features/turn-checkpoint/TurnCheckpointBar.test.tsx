// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TurnCheckpointBar } from './TurnCheckpointBar';
import type { UseTurnCheckpointResult } from './useTurnCheckpoint';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  hook: null as unknown as UseTurnCheckpointResult,
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('@/flow_chat/components/modern/ForkSessionButton', () => ({
  ForkSessionButton: () => <span data-test-fork />,
}));

vi.mock('./useTurnCheckpoint', () => ({
  useTurnCheckpoint: () => mocks.hook,
}));

vi.mock('./RewindConfirmDialog', () => ({
  RewindConfirmDialog: ({ open }: { open: boolean }) => (
    open ? <div data-test-rewind-dialog /> : null
  ),
}));

vi.mock('@openbitfun/ui', () => ({
  Tooltip: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Icon: ({ glyph }: { glyph?: React.ComponentType }) => (
    <span data-test-icon={glyph ? 'set' : 'missing'} />
  ),
  IconButton: ({
    'aria-label': ariaLabel,
    icon,
    onClick,
    disabled,
  }: {
    'aria-label'?: string;
    icon?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => <button type="button" aria-label={ariaLabel} onClick={onClick} disabled={disabled}>{icon}</button>,
}));

function hookState(overrides: Partial<UseTurnCheckpointResult> = {}): UseTurnCheckpointResult {
  return {
    visible: true,
    canRewind: true,
    blockedReason: null,
    checkpoint: {
      checkpointId: 'cp-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      turnIndex: 0,
      boundary: 'after_turn',
      capturedAtMs: 1,
      quality: 'exact',
    },
    snapshot: { status: 'ready', checkpointsByTurn: {}, capabilities: {} },
    dialogOpen: false,
    busy: false,
    error: null,
    turnsToRemove: 2,
    turnOrdinal: 1,
    conversationScopeSupported: true,
    openDialog: vi.fn(),
    closeDialog: vi.fn(),
    confirmRewind: vi.fn(),
    ...overrides,
  };
}

let root: Root | null = null;

function renderBar() {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(<TurnCheckpointBar sessionId="session-1" turnId="turn-1" enabled />);
  });
  return host;
}

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  document.body.replaceChildren();
});

describe('TurnCheckpointBar', () => {
  it('renders nothing when the turn is not eligible', () => {
    mocks.hook = hookState({ visible: false });
    const host = renderBar();
    expect(host.querySelector('[data-openbitfun-component="turn-checkpoint-bar"]')).toBeNull();
  });

  it('renders a checkpoint badge, rewind, and the existing fork action', () => {
    mocks.hook = hookState();
    const host = renderBar();
    expect(host.querySelector('[data-quality="exact"]')).toBeTruthy();
    expect(host.querySelector('[data-test-icon="set"]')).toBeTruthy();
    expect(host.querySelector('[data-test-fork]')).toBeTruthy();
    const rewind = host.querySelector<HTMLButtonElement>('button[aria-label="turnCheckpoint.rewind"]');
    expect(rewind?.disabled).toBe(false);
    act(() => rewind?.click());
    expect(mocks.hook.openDialog).toHaveBeenCalledTimes(1);
  });

  it('disables rewind with the concrete blocked reason instead of hiding it', () => {
    mocks.hook = hookState({ canRewind: false, blockedReason: 'remote' });
    const host = renderBar();
    const rewind = host.querySelector<HTMLButtonElement>('button[aria-label="turnCheckpoint.blockedRemote"]');
    expect(rewind?.disabled).toBe(true);
    expect(host.querySelector('[data-test-fork]')).toBeTruthy();
  });

  it('renders the dialog only when the hook opens it', () => {
    mocks.hook = hookState({ dialogOpen: true });
    const host = renderBar();
    expect(host.querySelector('[data-test-rewind-dialog]')).toBeTruthy();
  });
});
