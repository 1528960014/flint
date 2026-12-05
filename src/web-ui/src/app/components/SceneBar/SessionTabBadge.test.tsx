// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionNavStatus, SessionNavStatusKind } from '@/flow_chat/utils/sessionNavStatus';
import { WorkspaceKind, type WorkspaceInfo } from '@/shared/types';
import {
  SessionTabBadge,
  computeUnderglowPhaseDelayMs,
  resolveSessionTabVisualStatus,
} from './SessionTabBadge';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const statusHarness = vi.hoisted(() => ({
  statusBySession: new Map<string, SessionNavStatus>(),
}));

vi.mock('@/flow_chat/hooks/useSessionNavStatus', () => ({
  useSessionNavStatus: (sessionId: string) =>
    statusHarness.statusBySession.get(sessionId) ?? { kind: 'idle', pendingCount: 0 },
}));

vi.mock('@/app/components/AssistantAvatar', () => ({
  AssistantAvatar: ({ name, size }: { name?: string; size?: number }) => (
    <span data-testid="mock-assistant-avatar" data-name={name} data-size={size} />
  ),
}));

vi.mock('@/app/components/WorkspaceIcon/WorkspaceIcon', () => ({
  WorkspaceIcon: ({ size }: { size?: number }) => (
    <span data-testid="mock-workspace-icon" data-size={size} />
  ),
}));

const assistantWorkspace = {
  id: 'ws-assistant-1',
  name: '哈基米',
  rootPath: 'C:/tmp/assistant',
  workspaceKind: WorkspaceKind.Assistant,
  assistantId: 'hakimi',
  identity: { avatar: 'flint-char:v1:tufts:6', emoji: '🐾' },
} as unknown as WorkspaceInfo;

const normalWorkspace = {
  id: 'ws-code-1',
  name: 'flint',
  rootPath: 'C:/tmp/flint',
  workspaceKind: WorkspaceKind.Normal,
} as unknown as WorkspaceInfo;

describe('SessionTabBadge', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    statusHarness.statusBySession.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('maps all 10 session nav status kinds into 6 underglow tiers + idle', () => {
    const expected: Record<SessionNavStatusKind, ReturnType<typeof resolveSessionTabVisualStatus>> = {
      idle: null,
      running: 'running',
      approval: 'attention',
      input: 'attention',
      unread: 'unread',
      queued: 'queued',
      syncing: 'queued',
      error: 'error',
      paused: 'paused',
      stopped: 'paused',
    };

    for (const [kind, tone] of Object.entries(expected) as [
      SessionNavStatusKind,
      ReturnType<typeof resolveSessionTabVisualStatus>,
    ][]) {
      expect(resolveSessionTabVisualStatus(kind)).toBe(tone);
    }
  });

  it('computes deterministic non-positive phase delays for organic staggering', () => {
    const d1 = computeUnderglowPhaseDelayMs('session-alpha');
    const d2 = computeUnderglowPhaseDelayMs('session-alpha');
    const d3 = computeUnderglowPhaseDelayMs('session-beta');
    expect(d1).toBe(d2);
    expect(d1).toBeLessThanOrEqual(0);
    expect(d1).toBeGreaterThanOrEqual(-2100);
    expect(d3).toBeLessThanOrEqual(0);
    expect(d3).toBeGreaterThanOrEqual(-2100);
  });

  it('renders 3-layer optical underglow structure without legacy corner dot', () => {
    statusHarness.statusBySession.set('s-run', { kind: 'running', pendingCount: 0 });
    act(() => {
      root.render(<SessionTabBadge sessionId="s-run" workspace={assistantWorkspace} size={16} />);
    });

    const badge = container.querySelector<HTMLElement>('.openbitfun-scene-bar__session-badge')!;
    expect(badge.dataset.sessionStatus).toBe('running');
    expect(badge.dataset.sessionRawStatus).toBe('running');
    expect(badge.classList.contains('is-running')).toBe(true);
    expect(badge.style.getPropertyValue('--flint-underglow-delay')).toMatch(/^-\d+ms$|^0ms$/);
    expect(badge.querySelector('.openbitfun-scene-bar__underglow-wash')).not.toBeNull();
    expect(badge.querySelector('.openbitfun-scene-bar__badge-art')).not.toBeNull();
    expect(badge.querySelector('.openbitfun-scene-bar__underglow-bar')).not.toBeNull();
    expect(badge.querySelector('.openbitfun-scene-bar__underglow-core')).not.toBeNull();
    expect(badge.querySelector('.openbitfun-scene-bar__session-dot')).toBeNull();
    expect(badge.querySelector('[data-testid="mock-assistant-avatar"]')).not.toBeNull();
  });

  it('keeps underglow layers mounted in idle state for smooth transitions and supports workspace icons', () => {
    statusHarness.statusBySession.set('s-idle', { kind: 'idle', pendingCount: 0 });
    act(() => {
      root.render(<SessionTabBadge sessionId="s-idle" workspace={normalWorkspace} size={16} />);
    });

    const badge = container.querySelector<HTMLElement>('.openbitfun-scene-bar__session-badge')!;
    expect(badge.dataset.sessionStatus).toBe('idle');
    expect(badge.className).toBe('openbitfun-scene-bar__session-badge');
    expect(badge.querySelector('.openbitfun-scene-bar__underglow-bar')).not.toBeNull();
    expect(badge.querySelector('[data-testid="mock-workspace-icon"]')).not.toBeNull();
  });
});
