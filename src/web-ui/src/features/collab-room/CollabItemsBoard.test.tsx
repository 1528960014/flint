// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CollabItemsBoard } from './CollabItemsBoard';
import type { RoomItemView } from './types';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, options?: Record<string, unknown>) => {
  if (options && 'name' in options) return `${key}:${String(options.name)}`;
  if (options && 'title' in options) return `${key}:${String(options.title)}`;
  return key;
};

const agents = [
  {
    roomAgentId: 'dev_a:agent-1',
    principalId: 'dev_a',
    assistantId: 'agent-1',
    displayName: 'ArchBot',
    engineType: 'standard',
    roleTags: [],
    accessTier: 'sandbox_write' as const,
    offlineAccessTier: 'observe' as const,
    status: 'idle' as const,
    priority: 100,
    allowProjectMemoryRead: false,
  },
];

const items: RoomItemView[] = [
  {
    itemId: 'i1',
    title: 'Fix incremental sync',
    status: 'planned',
    assignee: null,
    notes: [{ author: 'Bob', body: 'watch the hop counter', createdAt: 10 }],
    createdAt: 1,
    updatedAt: 20,
    lastEventId: 'ev-1',
  },
  {
    itemId: 'i2',
    title: 'Ship lane 4',
    status: 'done',
    assignee: 'ArchBot',
    notes: [],
    createdAt: 2,
    updatedAt: 30,
    lastEventId: 'ev-2',
  },
];

async function mountBoard(
  props: Partial<Parameters<typeof CollabItemsBoard>[0]> = {},
): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <CollabItemsBoard
        items={items}
        mountedAgents={agents}
        t={t}
        onItemOp={vi.fn(async () => {})}
        onDispatchHandoff={vi.fn()}
        {...props}
      />,
    );
  });
  return { container, root };
}

function click(container: HTMLDivElement, selector: string) {
  const btn = container.querySelector<HTMLButtonElement>(selector);
  if (!btn) throw new Error(`missing ${selector}`);
  btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  return btn;
}

/** Set a controlled input value through the native prototype setter so React
 *  sees the change (plain `.value=` is swallowed by the value tracker). */
function typeText(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('CollabItemsBoard', () => {
  let mounted: { container: HTMLDivElement; root: Root } | null = null;

  afterEach(() => {
    if (mounted) act(() => mounted.root.unmount());
    mounted?.container.remove();
  });

  it('renders item cards with status pills and notes', async () => {
    mounted = await mountBoard();
    const el = mounted.container;
    expect(el.querySelector('[data-testid="collab-item-i1"]')).not.toBeNull();
    const pills = el.querySelectorAll('[data-testid="collab-item-status-pill"]');
    expect(pills.length).toBe(2);
    expect(el.textContent).toContain('collabRoom.items.status.planned');
    expect(el.querySelector('[data-testid="collab-item-i2"]')?.textContent).toContain(
      'collabRoom.items.assignee:ArchBot',
    );
    expect(el.querySelector('[data-testid="collab-item-i1"]')?.textContent).toContain(
      'watch the hop counter',
    );
  });

  it('creates a new item through the add form', async () => {
    const onItemOp = vi.fn(async () => {});
    mounted = await mountBoard({ onItemOp });
    const el = mounted.container;
    const input = el.querySelector<HTMLInputElement>('[data-testid="collab-items-new-title"]');
    typeText(input!, 'New task');
    await act(async () => {
      click(el, '[data-testid="collab-items-create"]');
    });
    expect(onItemOp).toHaveBeenCalledWith({ action: 'add', title: 'New task' });
  });

  it('opens the note form and submits a comment op', async () => {
    const onItemOp = vi.fn(async () => {});
    mounted = await mountBoard({ onItemOp });
    const el = mounted.container;
    await act(async () => {
      click(el, '[data-testid="collab-item-note-i1"]');
    });
    const textarea = el.querySelector<HTMLTextAreaElement>('[data-testid="collab-item-i1"] textarea');
    typeText(textarea!, 'needs gpu05 gate');
    await act(async () => {
      el
        .querySelectorAll<HTMLButtonElement>('[data-testid="collab-item-i1"] button')
        .forEach(b => {
          if (b.textContent?.includes('collabRoom.items.noteSubmit')) b.click();
        });
    });
    expect(onItemOp).toHaveBeenCalledWith({
      action: 'comment',
      itemId: 'i1',
      note: 'needs gpu05 gate',
    });
  });

  it('dispatches a handoff from a non-done item card', async () => {
    const onDispatchHandoff = vi.fn();
    mounted = await mountBoard({ onDispatchHandoff });
    await act(async () => {
      click(mounted!.container, '[data-testid="collab-item-handoff-i1"]');
    });
    expect(onDispatchHandoff).toHaveBeenCalledWith(items[0]);
  });

  it('renders the empty placeholder without items', async () => {
    mounted = await mountBoard({ items: [] });
    expect(mounted.container.querySelector('[data-testid="collab-items-empty"]')).not.toBeNull();
  });

  it('tolerates legacy string notes and unknown status without crashing', async () => {
    const legacyItem = {
      ...items[0],
      itemId: 'i-legacy',
      status: 'open',
      notes: 'legacy line one\nlegacy line two',
    } as unknown as RoomItemView;
    mounted = await mountBoard({ items: [legacyItem] });
    const card = mounted.container.querySelector('[data-testid="collab-item-i-legacy"]');
    expect(card?.textContent).toContain('legacy line one');
    expect(card?.textContent).toContain('legacy line two');
  });
});
