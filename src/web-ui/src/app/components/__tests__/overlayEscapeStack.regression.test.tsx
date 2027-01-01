// @vitest-environment jsdom
import React, { act, useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOverlayPortal, subscribeOverlayInteraction } from '@openbitfun/ui';
import { useSuperAgentStore, type SuperAgentOverview } from '@/core/super-agent';
import { useSceneStore } from '@/app/stores/sceneStore';
import {
  flintKernelAPI,
  type TreeNodeSummary,
} from '@/infrastructure/api/service-api/FlintKernelAPI';

const mocks = vi.hoisted(() => ({
  appearance: { mode: 'dark' as 'light' | 'dark' },
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
  i18nService: { t: (key: string) => key },
}));

vi.mock('@/infrastructure/appearance', () => ({
  useAppearance: () => ({ current: mocks.appearance }),
  getAppearanceOverlayHost: () => null,
}));

vi.mock('@/infrastructure/appearance/runtime/AppearanceOverlayHost', () => ({
  getAppearanceOverlayHost: () => null,
}));

vi.mock('@/shared/utils/logger', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

import { SuperAgentShellCapsule } from '../SceneTopBar/SuperAgentShellCapsule';
import { KernelBranchTreePopover } from '@/flow_chat/components/modern/KernelBranchTreePopover';
import { InlineVisualCard } from '@/infrastructure/markdown/InlineVisualCard';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeOverview(): SuperAgentOverview {
  const now = new Date().toISOString();
  return {
    chiefConfig: {
      chiefId: 'chief',
      displayName: 'Super Agent',
      engine: 'Standard',
      modelId: null,
      proactiveEnabled: true,
      patrolCooldownSecs: 900,
      stallThresholdSecs: 1800,
      maxConcurrentWriteWorkers: 4,
      maxRetryRounds: 2,
      updatedAt: now,
    },
    templates: [],
    poolStats: {
      activeWriteWorkers: 0,
      maxConcurrentWriteWorkers: 4,
      activeReadonlyWorkers: 0,
      activeLeadAssistants: 0,
      interruptedWorkers: 0,
      pendingApprovals: 0,
      activeAlerts: 0,
    },
    profiles: [],
    missions: [],
    delegations: [{
      delegationId: 'dlg_running',
      missionId: 'msn_running',
      targetAssistantId: 'assistant',
      status: 'running',
      title: 'Running delegation',
      summary: 'Working',
      createdAt: now,
      updatedAt: now,
    }],
    workers: [],
    pendingApprovals: [],
    activeAlerts: [],
    activeThreads: [],
    recentTimeline: [],
    vectorConfig: {
      enabled: false,
      providerKind: 'cloud_open_ai',
      endpoint: '',
      model: '',
      dimensions: null,
      hasApiKey: false,
      apiKeyMasked: null,
    },
  };
}

const TREE_NODES: TreeNodeSummary[] = [
  {
    id: 'e_root',
    parentId: null,
    turnId: null,
    kindLabel: 'session',
    preview: 'root',
    isActiveLeaf: true,
    isOnActivePath: true,
    childCount: 0,
  },
];

function PortalOuterHarness({ testId }: { testId: string }) {
  const [open, setOpen] = useState(false);
  const surfaceRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
      setOpen(false);
    };
    return subscribeOverlayInteraction(surfaceRef, 'keydown', onKeyDown);
  }, [open]);

  return (
    <div>
      <button type="button" data-testid={`${testId}-trigger`} onClick={() => setOpen(true)}>
        open
      </button>
      {open && createOverlayPortal(
        <div ref={surfaceRef} tabIndex={-1} role="dialog" data-testid={`${testId}-panel`}>
          outer overlay
        </div>,
      )}
    </div>
  );
}

function dispatchEscape(target: EventTarget) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Overlay Escape stack regression (P1-1)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.restoreAllMocks();
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    vi.spyOn(flintKernelAPI, 'getTree').mockResolvedValue(TREE_NODES);
    vi.spyOn(flintKernelAPI, 'onBranchSwitched').mockResolvedValue(() => {});
    useSceneStore.setState({ activeTabId: 'session:test' });
    useSuperAgentStore.setState({ overview: makeOverview(), busyAction: null });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.querySelectorAll('[data-openbitfun-overlay-host="true"]').forEach(node => node.remove());
    vi.restoreAllMocks();
  });

  it('closes only the inner InlineVisualCard overlay before an outer OverlayCoordinator portal', () => {
    act(() => {
      root.render(
        <>
          <PortalOuterHarness testId="outer-portal" />
          <InlineVisualCard html="<p>chart</p>" title="Inner" />
        </>,
      );
    });

    // Open outer portal first so its listener registers earlier.
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="outer-portal-trigger"]')!.click();
    });
    const outerPanel = () => document.querySelector<HTMLDivElement>('[data-testid="outer-portal-panel"]');
    expect(outerPanel()).not.toBeNull();

    // Open inner InlineVisualCard overlay second.
    act(() => {
      const expandButtons = document.querySelectorAll<HTMLButtonElement>('.flint-visual-card__action');
      expandButtons[3]!.click();
    });
    const innerOverlay = () => document.querySelector<HTMLDivElement>('.flint-visual-overlay');
    expect(innerOverlay()).not.toBeNull();

    // Even when Escape originates from the outer panel, only the inner top layer closes.
    dispatchEscape(outerPanel()!);
    expect(innerOverlay()).toBeNull();
    expect(outerPanel()).not.toBeNull();

    // Second Escape closes the outer portal.
    dispatchEscape(outerPanel()!);
    expect(outerPanel()).toBeNull();
  });

  it('closes only the inner InlineVisualCard overlay before an outer KernelBranchTreePopover', async () => {
    act(() => {
      root.render(
        <>
          <KernelBranchTreePopover sessionId="sess-esc-1" />
          <InlineVisualCard html="<p>tree-inner</p>" title="Inner" />
        </>,
      );
    });

    // Open outer KernelBranchTreePopover first.
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="flowchat-header-kernel-branch-tree"]')!.click();
    });
    await flushMicrotasks();
    const treePanel = () => document.querySelector<HTMLDivElement>('[data-testid="kernel-branch-tree-panel"]');
    expect(treePanel()).not.toBeNull();

    // Open inner InlineVisualCard overlay second.
    act(() => {
      const expandButtons = document.querySelectorAll<HTMLButtonElement>('.flint-visual-card__action');
      expandButtons[3]!.click();
    });
    const innerOverlay = () => document.querySelector<HTMLDivElement>('.flint-visual-overlay');
    expect(innerOverlay()).not.toBeNull();

    // First Escape closes only the inner InlineVisualCard overlay.
    dispatchEscape(treePanel()!);
    expect(innerOverlay()).toBeNull();
    expect(treePanel()).not.toBeNull();

    // Second Escape closes KernelBranchTreePopover.
    dispatchEscape(treePanel()!);
    expect(treePanel()).toBeNull();
  });

  it('yields SuperAgentShellCapsule Escape to an active OverlayCoordinator layer and closes one per press', () => {
    act(() => {
      root.render(
        <>
          <SuperAgentShellCapsule />
          <InlineVisualCard html="<p>capsule-inner</p>" title="Inner" />
        </>,
      );
    });

    // Open inline SuperAgentShellCapsule first.
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="sa-shell-capsule-btn"]')!.click();
    });
    const inbox = () => document.querySelector<HTMLDivElement>('[data-testid="sa-shell-inbox-popover"]');
    expect(inbox()).not.toBeNull();

    // Open portalled InlineVisualCard overlay second.
    act(() => {
      const expandButtons = document.querySelectorAll<HTMLButtonElement>('.flint-visual-card__action');
      expandButtons[3]!.click();
    });
    const innerOverlay = () => document.querySelector<HTMLDivElement>('.flint-visual-overlay');
    expect(innerOverlay()).not.toBeNull();

    // First Escape closes only the inner portal overlay.
    dispatchEscape(inbox()!);
    expect(innerOverlay()).toBeNull();
    expect(inbox()).not.toBeNull();

    // Second Escape closes the inline SuperAgentShellCapsule inbox.
    dispatchEscape(inbox()!);
    expect(inbox()).toBeNull();
  });

  it('lets SuperAgentShellCapsule capture Escape ahead of an earlier bubble listener', () => {
    let outerClosed = false;
    const outerListener = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      outerClosed = true;
    };
    window.addEventListener('keydown', outerListener);

    try {
      act(() => {
        root.render(<SuperAgentShellCapsule />);
      });
      act(() => {
        document.querySelector<HTMLButtonElement>('[data-testid="sa-shell-capsule-btn"]')!.click();
      });
      const inbox = () => document.querySelector<HTMLDivElement>('[data-testid="sa-shell-inbox-popover"]');
      expect(inbox()).not.toBeNull();

      // First Escape closes SuperAgentShellCapsule without triggering the earlier outer listener.
      dispatchEscape(inbox()!);
      expect(inbox()).toBeNull();
      expect(outerClosed).toBe(false);

      // Second Escape reaches the outer listener.
      dispatchEscape(document.body);
      expect(outerClosed).toBe(true);
    } finally {
      window.removeEventListener('keydown', outerListener);
    }
  });
});
