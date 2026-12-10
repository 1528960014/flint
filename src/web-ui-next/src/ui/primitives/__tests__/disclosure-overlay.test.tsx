import { act, createRef, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import * as U from '@/ui';
import { click, find, focus, frames, key, mount, slot } from './harness';

describe('disclosures, selection and layered interaction', () => {
  it('returns focus when a controlled collapsible closes around its focused child', async () => {
    const change = vi.fn();
    const tree = (open: boolean) => <U.Collapsible open={open} onOpenChange={change}><U.CollapsibleTrigger>Files</U.CollapsibleTrigger>
      <U.CollapsiblePanel keepMounted><input aria-label="Filter" /></U.CollapsiblePanel></U.Collapsible>;
    const view = await mount(tree(true));
    expect(slot('collapsible-trigger').getAttribute('aria-controls')).toBe(slot('collapsible-panel').id);
    await click(slot('collapsible-trigger'));
    expect(change.mock.calls).toEqual([[false]]);
    expect(slot('collapsible-trigger').getAttribute('aria-expanded')).toBe('true');
    await focus(find('input'));
    await view.render(tree(false));
    expect(document.activeElement).toBe(slot('collapsible-trigger'));
    expect(slot('collapsible-panel').hasAttribute('inert')).toBe(true);
  });

  it('preserves an explicit external tab indicator without adding another selected face', async () => {
    const target = createRef<HTMLButtonElement>(), decoration = createRef<HTMLSpanElement>();
    await mount(<U.Tabs defaultValue="a"><U.TabsList>
      <U.TabsTrigger ref={target} value="a">A</U.TabsTrigger><U.TabsTrigger value="b">B</U.TabsTrigger>
      <U.SlidingPill targetRef={target} ref={decoration} activeKey="a" />
    </U.TabsList></U.Tabs>);
    expect(target.current?.getAttribute('aria-selected')).toBe('true');
    expect(decoration.current).toBe(slot('sliding-pill'));
    expect(decoration.current?.getAttribute('aria-hidden')).toBe('true');
    expect(document.querySelector('[data-slot="spring-pill"]')).toBeNull();
  });

  it('moves among enabled headers without changing disclosure, and single-open values stay arrays', async () => {
    const change = vi.fn();
    await mount(<U.Accordion defaultValue={['a']} onValueChange={change}>{['a', 'b', 'c'].map(id =>
      <U.AccordionItem key={id} value={id} disabled={id === 'b'}><U.AccordionHeader>
        <U.AccordionTrigger>{id}</U.AccordionTrigger></U.AccordionHeader><U.AccordionPanel>{id}</U.AccordionPanel></U.AccordionItem>
    )}</U.Accordion>);
    const [a, , c] = document.querySelectorAll<HTMLElement>('[data-slot="accordion-trigger"]');
    await focus(a!);
    await key(a!, 'ArrowDown');
    expect(document.activeElement).toBe(c);
    await key(c!, 'Home');
    expect(document.activeElement).toBe(a);
    await key(a!, 'End');
    expect(document.activeElement).toBe(c);
    expect(change).not.toHaveBeenCalled();
    await click(c!);
    expect(change.mock.calls).toEqual([[['c']]]);
    expect(a?.getAttribute('aria-expanded')).toBe('false');
    expect(c?.getAttribute('aria-expanded')).toBe('true');
    expect(slot('accordion-header').tagName).toBe('H3');
  });

  it('gives pressed buttons a roving group; controlled value never changes by itself', async () => {
    const change = vi.fn();
    await mount(<U.ToggleGroup multiple value={['one']} aria-label="Layers" onValueChange={change}>
      <U.ToggleGroupItem value="one">One</U.ToggleGroupItem><U.ToggleGroupItem value="two">Two</U.ToggleGroupItem></U.ToggleGroup>);
    const [one, two] = document.querySelectorAll<HTMLElement>('[data-slot="toggle-group-item"]');
    await focus(one!);
    await key(one!, 'ArrowRight');
    expect(document.activeElement).toBe(two);
    await click(two!);
    expect(change.mock.calls).toEqual([[['one', 'two']]]);
    expect(one?.getAttribute('aria-pressed')).toBe('true');
    expect(two?.getAttribute('aria-pressed')).toBe('false');
  });

  it('uses one named, logically sided dialog with independent close guards', async () => {
    const guard = vi.fn(() => false), change = vi.fn();
    await mount(<U.Sheet canClose={guard} onOpenChange={change}><U.SheetTrigger>Preview</U.SheetTrigger>
      <U.SheetContent side="start" backdropClassName="overlay"><U.SheetTitle>Inspector</U.SheetTitle>
        <U.SheetDescription>Read only</U.SheetDescription><U.SheetClose>Close</U.SheetClose></U.SheetContent></U.Sheet>);
    await click(slot('sheet-trigger'));
    await frames();
    const content = slot('sheet-content');
    expect(document.querySelectorAll('[role=dialog]')).toHaveLength(1);
    expect(content.getAttribute('aria-labelledby')).toBe(slot('sheet-title').id);
    expect(content.dataset.side).toBe('start');
    expect(slot('sheet-backdrop').classList.contains('overlay')).toBe(true);
    await click(slot('sheet-close'));
    await key(slot('sheet-close'), 'Escape', { isComposing: true });
    expect(change.mock.calls).toEqual([[true]]);
    guard.mockReturnValue(true);
    await key(slot('sheet-close'), 'Escape');
    expect(change.mock.calls).toEqual([[true], [false]]);
  });

  it('focuses cancel first, prevents double confirmation, retains failure and closes only on success', async () => {
    let reject!: (reason: Error) => void;
    const confirm = vi.fn<() => Promise<void>>().mockImplementationOnce(() => new Promise((_, no) => { reject = no; })).mockResolvedValue(undefined);
    const change = vi.fn();
    await mount(<U.AlertDialog onOpenChange={change}><U.AlertDialogTrigger>Remove</U.AlertDialogTrigger>
      <U.AlertDialogContent><U.AlertDialogTitle>Delete file?</U.AlertDialogTitle><U.AlertDialogDescription>Cannot undo</U.AlertDialogDescription>
        <U.AlertDialogAction onConfirm={confirm}>Delete</U.AlertDialogAction><U.AlertDialogCancel>Keep</U.AlertDialogCancel>
      </U.AlertDialogContent></U.AlertDialog>);
    await click(slot('alert-dialog-trigger'));
    await frames();
    expect(slot('alert-dialog-content').getAttribute('role')).toBe('alertdialog');
    expect(document.activeElement).toBe(slot('alert-dialog-cancel'));
    await click(slot('alert-dialog-action'));
    await click(slot('alert-dialog-action'));
    await key(slot('alert-dialog-content'), 'Escape');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(change.mock.calls).toEqual([[true]]);
    await act(async () => reject(new Error('File is locked')));
    expect(find('[role=alert]').textContent).toBe('File is locked');
    await click(slot('alert-dialog-action'));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(change.mock.calls).toEqual([[true], [false]]);
  });

  it.each(['ContextMenu', 'Shift+F10', 'pointer'])('opens a context menu via %s and preserves native editing menus', async via => {
    const choose = vi.fn();
    const content = (node: ReactNode) => <U.ContextMenu><U.ContextMenuTrigger render={<div />}>{node}</U.ContextMenuTrigger>
      <U.ContextMenuContent><U.ContextMenuItem disabled onClick={choose}>Blocked</U.ContextMenuItem><U.ContextMenuSeparator />
        <U.ContextMenuItem onClick={choose}>Open</U.ContextMenuItem></U.ContextMenuContent></U.ContextMenu>;
    await mount(content(<input aria-label="Edit" />));
    const target = slot('context-menu-trigger');
    const native = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    await act(async () => { find('input').dispatchEvent(native); });
    expect(native.defaultPrevented).toBe(false);
    expect(document.querySelector('[role=menu]')).toBeNull();
    await focus(target);
    if (via === 'pointer') await act(async () => { target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })); });
    else await key(target, via === 'ContextMenu' ? via : 'F10', { shiftKey: via !== 'ContextMenu' });
    await frames();
    expect(slot('context-menu-content').getAttribute('role')).toBe('menu');
    expect(slot('context-menu-separator').tabIndex).toBe(-1);
    await click(slot('context-menu-item'));
    expect(choose).not.toHaveBeenCalled();
    await key(slot('context-menu-content'), 'Escape');
    await frames();
    expect(document.activeElement).toBe(target);
  });

  it('opens PreviewCard from a real focused link without moving focus', async () => {
    const change = vi.fn();
    await mount(<U.HoverCard onOpenChange={change}><U.HoverCardTrigger href="#profile" delay={0}>Ada</U.HoverCardTrigger>
      <U.HoverCardContent>Preview</U.HoverCardContent></U.HoverCard>);
    const link = slot<HTMLAnchorElement>('hover-card-trigger');
    expect(link.getAttribute('href')).toBe('#profile');
    await focus(link);
    await frames();
    expect(slot('hover-card-content').textContent).toBe('Preview');
    expect(document.activeElement).toBe(link);
    await key(link, 'Escape');
    await frames();
    expect(document.querySelector('[data-slot="hover-card-content"]')).toBeNull();
    expect(change.mock.calls).toEqual([[true], [false]]);
  });
});
