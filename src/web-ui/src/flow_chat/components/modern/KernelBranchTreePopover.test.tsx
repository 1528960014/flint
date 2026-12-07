// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  flintKernelAPI,
  type TreeNodeSummary,
} from '@/infrastructure/api/service-api/FlintKernelAPI';
import { KernelBranchTreePopover } from './KernelBranchTreePopover';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockTranslate = (key: string) => key;

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: mockTranslate,
  }),
}));

vi.mock('@openbitfun/ui', async (importOriginal) => {
  const ReactModule = await import('react');
  const actual = await importOriginal<typeof import('@openbitfun/ui')>();
  return {
    ...actual,
    Tooltip: ({ children }: { children: React.ReactNode }) => (
      <ReactModule.Fragment>{children}</ReactModule.Fragment>
    ),
    IconButton: ReactModule.forwardRef<
      HTMLButtonElement,
      React.ButtonHTMLAttributes<HTMLButtonElement> & { icon?: React.ReactNode; size?: string; variant?: string }
    >(({ children, icon, size: _s, variant: _v, ...props }, ref) => (
      <button ref={ref} type="button" {...props}>
        {icon}
        {children}
      </button>
    )),
    Input: ReactModule.forwardRef<
      HTMLInputElement,
      React.InputHTMLAttributes<HTMLInputElement> & { size?: string }
    >(({ size: _s, ...props }, ref) => <input ref={ref} {...props} />),
  };
});

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('KernelBranchTreePopover', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    vi.spyOn(flintKernelAPI, 'onBranchSwitched').mockResolvedValue(() => {});
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
  });

  it('loads SessionTree nodes and switches branches with an optional branch summary', async () => {
    const initialNodes: TreeNodeSummary[] = [
      {
        id: 'e_root',
        parentId: null,
        turnId: null,
        kindLabel: 'session',
        preview: 'standard',
        isActiveLeaf: false,
        isOnActivePath: true,
        childCount: 1,
      },
      {
        id: 'e_turn1',
        parentId: 'e_root',
        turnId: 't1',
        kindLabel: 'user',
        preview: 'Implement Phase 3',
        isActiveLeaf: false,
        isOnActivePath: true,
        childCount: 2,
      },
      {
        id: 'e_leaf_a',
        parentId: 'e_turn1',
        turnId: 't1',
        kindLabel: 'assistant',
        preview: 'Branch A attempt',
        isActiveLeaf: true,
        isOnActivePath: true,
        childCount: 0,
      },
      {
        id: 'e_leaf_b',
        parentId: 'e_turn1',
        turnId: 't2',
        kindLabel: 'assistant',
        preview: 'Branch B alternative',
        isActiveLeaf: false,
        isOnActivePath: false,
        childCount: 0,
      },
    ];

    const getTreeSpy = vi.spyOn(flintKernelAPI, 'getTree').mockResolvedValue(initialNodes);
    const switchBranchSpy = vi.spyOn(flintKernelAPI, 'switchBranch').mockResolvedValue({
      sessionId: 'sess-tree-1',
      presetId: 'standard',
      model: 'gpt-5',
      provider: 'openai_responses',
      activeLeafId: 'e_leaf_b',
      entryCount: 5,
    });
    const onBranchSwitched = vi.fn();

    root = createRoot(container);
    act(() => {
      root!.render(
        <KernelBranchTreePopover
          sessionId="sess-tree-1"
          onBranchSwitched={onBranchSwitched}
        />,
      );
    });

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="flowchat-header-kernel-branch-tree"]',
    );
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger!.click();
    });
    await flushMicrotasks();

    expect(getTreeSpy).toHaveBeenCalledWith('sess-tree-1');
    const nodes = Array.from(
      document.querySelectorAll<HTMLLIElement>('[data-testid="kernel-branch-tree-node"]'),
    );
    expect(nodes).toHaveLength(4);

    const branchBNode = nodes.find((el) => el.getAttribute('data-entry-id') === 'e_leaf_b');
    expect(branchBNode).toBeDefined();

    await act(async () => {
      branchBNode!.querySelector<HTMLButtonElement>('button')!.click();
    });

    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="kernelBranchTree.summaryPlaceholder"]',
    );
    expect(input).not.toBeNull();

    const valueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      valueSetter?.call(input, 'Try alternative approach from branch B');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const confirmBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="kernel-branch-tree-confirm-switch"]',
    );
    expect(confirmBtn).not.toBeNull();

    await act(async () => {
      confirmBtn!.click();
    });
    await flushMicrotasks();

    expect(switchBranchSpy).toHaveBeenCalledWith({
      sessionId: 'sess-tree-1',
      targetEntryId: 'e_leaf_b',
      branchSummary: 'Try alternative approach from branch B',
    });
    expect(onBranchSwitched).toHaveBeenCalledTimes(1);
  });
});
