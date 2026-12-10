import { act, StrictMode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import * as U from '@/ui';
import { click, find, focus, frames, input, key, mount, slot } from './harness';

const entries: U.CommandEntry[] = [
  { id: 'add', label: 'Create', keywords: ['new'] },
  { id: 'find', label: 'Search', keywords: ['lookup'] },
  { id: 'sync', label: 'Synchronize', disabled: true },
];
function command(execute: (id: string) => void, extra?: Partial<U.CommandProps>) {
  return <U.Command items={entries} onExecute={execute} {...extra}><U.CommandInput aria-label="Commands" />
    <U.CommandEmpty>Nothing found</U.CommandEmpty><U.CommandList>
      {entry => <U.CommandItem key={entry.id} entry={entry} />}
    </U.CommandList></U.Command>;
}
describe('inline command list', () => {
  it('filters labels + keywords, uses an active descendant and executes stable ids exactly once', async () => {
    const execute = vi.fn();
    await mount(command(execute));
    const box = slot<HTMLInputElement>('command-input');
    await focus(box);
    expect(box.getAttribute('role')).toBe('combobox');
    expect(box.getAttribute('aria-controls')).toBe(slot('command-list').id);
    await input(box, 'LOOKUP');
    expect(document.querySelectorAll('[role=option]')).toHaveLength(1);
    await key(box, 'ArrowDown');
    expect(document.getElementById(box.getAttribute('aria-activedescendant')!)?.textContent).toBe('Search');
    await key(box, 'Enter');
    expect(execute.mock.calls).toEqual([['find']]);
    expect(document.activeElement).toBe(box);
    await input(box, 'new');
    await click(slot('command-item'));
    expect(execute.mock.calls).toEqual([['find'], ['add']]);
  });

  it('lets Escape leave the containing dialog; an inline list is not another modal', async () => {
    const execute = vi.fn(), change = vi.fn();
    await mount(<U.Dialog onOpenChange={change}><U.DialogTrigger>Commands</U.DialogTrigger>
      <U.DialogContent><U.DialogTitle>Commands</U.DialogTitle>{command(execute)}</U.DialogContent></U.Dialog>);
    await click(slot('dialog-trigger'));
    await frames();
    const box = slot('command-input');
    await focus(box);
    await key(box, 'Escape', { isComposing: true });
    expect(change.mock.calls).toEqual([[true]]);
    await key(box, 'Escape');
    await frames();
    expect(execute).not.toHaveBeenCalled();
    expect(change.mock.calls).toEqual([[true], [false]]);
    expect(document.activeElement).toBe(slot('dialog-trigger'));
  });

  it('never executes empty, disabled or composing selections, and honors controlled queries', async () => {
    const execute = vi.fn(), change = vi.fn();
    const view = await mount(command(execute, { query: 'new', onQueryChange: change }));
    const box = slot<HTMLInputElement>('command-input');
    await focus(box);
    expect(slot('command-item').textContent).toBe('Create');
    await input(box, 'other');
    expect(change.mock.calls).toContainEqual(['other']);
    expect(box.value).toBe('new');
    await act(async () => { box.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    await key(box, 'Enter');
    await act(async () => { box.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    await key(box, 'Enter', { isComposing: true });
    await view.render(command(execute, { query: 'sync' }));
    await click(slot('command-item'));
    await key(box, 'Enter');
    await view.render(command(execute, { query: 'missing' }));
    expect(slot('command-empty').textContent).toBe('Nothing found');
    expect(document.querySelector('[data-slot=command-item]')).toBeNull();
    await key(box, 'Enter');
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('external notice identity → one Base toast lifecycle', () => {
  it('deduplicates, updates and dismisses exactly once, without stealing focus or duplicating announcements', async () => {
    const dismiss = vi.fn(), action = vi.fn();
    function tree(notices: U.ToastNotice[]) {
      return <StrictMode><button id="origin">Home</button><U.ToastProvider notices={notices} onDismiss={dismiss}>
        <U.ToastViewport label="Notifications" closeLabel="Dismiss notice" /></U.ToastProvider></StrictMode>;
    }
    const view = await mount(tree([]));
    const origin = find('#origin');
    await focus(origin);
    const notice = { id: 'a', title: 'Saved', description: 'Local copy', action: { label: 'Undo', onClick: action } };
    await view.render(tree([notice, { ...notice, title: 'Saved again' }]));
    expect(document.activeElement).toBe(origin);
    expect(document.querySelectorAll('[data-slot=toast]')).toHaveLength(1);
    expect(slot('toast-title').textContent).toBe('Saved again');
    expect(slot('toast-description').textContent).toBe('Local copy');
    expect(document.querySelectorAll('[aria-live=polite]')).toHaveLength(1);
    expect(document.querySelector('[role=alert]')).toBeNull();
    await key(origin, 'F6');
    expect(document.activeElement).toBe(slot('toast-viewport'));
    await key(slot('toast-viewport'), 'F6');
    expect(document.activeElement).toBe(origin);
    await click(slot('toast-action'));
    expect(action).toHaveBeenCalledTimes(1);
    expect(dismiss).not.toHaveBeenCalled();
    await click(slot('toast-close'));
    expect(dismiss.mock.calls).toEqual([['a']]);
    await view.render(tree([notice])); // Retained upstream id cannot resurrect a dismissed toast.
    await view.render(tree([]));
    expect(dismiss.mock.calls).toEqual([['a']]);
    await view.render(tree([notice]));
    expect(slot('toast-title').textContent).toBe('Saved');
    await view.render(tree([]));
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('uses Base timeout, focus pause, priority and limit; ordinary updates do not renew a clock', async () => {
    vi.useFakeTimers();
    try {
      const dismiss = vi.fn();
      function tree(title: string) {
        return <U.ToastProvider onDismiss={dismiss} timeoutMs={200} limit={2} notices={[
          { id: 'old', title: 'Background', timeoutMs: 0 },
          { id: 'urgent', title: 'Conflict', priority: 'high', tone: 'danger' },
          { id: 'normal', title, timeoutMs: 100 },
        ]}><U.ToastViewport label="Notifications" /></U.ToastProvider>;
      }
      const view = await mount(tree('Saving'));
      expect(document.querySelectorAll('[data-slot=toast][data-limited]')).toHaveLength(1);
      expect(document.querySelectorAll('[role=alert]')).toHaveLength(1);
      const viewport = slot('toast-viewport');
      await act(async () => { viewport.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
      await act(async () => vi.advanceTimersByTime(2000));
      expect(dismiss).not.toHaveBeenCalled();
      await act(async () => { viewport.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); });
      await act(async () => vi.advanceTimersByTime(75));
      await view.render(tree('Saved'));
      await act(async () => vi.advanceTimersByTime(30));
      expect(dismiss.mock.calls).toEqual([['normal']]);
      await act(async () => vi.advanceTimersByTime(10000));
      expect(dismiss.mock.calls).toEqual([['normal']]);
      await view.unmount();
    } finally { vi.useRealTimers(); }
  });

  it('uses explicit timeout even for an action, or stays persistent when upstream owns timing', async () => {
    const dismiss = vi.fn();
    const view = await mount(<U.ToastProvider timeoutMs={0} notices={[
      { id: 'manual', title: 'Pending' },
      { id: 'undo', title: 'Moved', action: { label: 'Undo', onClick: vi.fn() }, timeoutMs: 10 },
    ]} onDismiss={dismiss}><U.ToastViewport label="Notifications" /></U.ToastProvider>);
    await frames();
    expect(dismiss.mock.calls).toEqual([['undo']]);
    await view.unmount();
  });
});
