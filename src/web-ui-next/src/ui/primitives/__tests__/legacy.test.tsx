import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import * as ui from '@/ui';
import * as primitive from '@/ui/primitives';
import { Button as DirectButton, type ButtonSize, type ButtonVariant, type ButtonProps } from '../Button';
import { Dialog as DirectDialog, type DialogProps, type DialogContentProps } from '../Dialog';
import { Input as DirectInput, type InputProps } from '../Input';
import { Menu as DirectMenu, type MenuContentProps } from '../Menu';
import { Popover as DirectPopover, type PopoverContentProps } from '../Popover';
import { ScrollArea as DirectScrollArea, type ScrollAreaProps } from '../ScrollArea';
import { Select as DirectSelect, type SelectChildren, type SelectOption, type SelectProps } from '../Select';
import { Switch as DirectSwitch, type SwitchProps } from '../Switch';
import { Tabs as DirectTabs } from '../Tabs';
import { Tooltip as DirectTooltip, type TooltipProps } from '../Tooltip';
import { click, find, focus, frames, input, key, mount, slot } from './harness';

describe('original imports, DOM hosts and controlled contracts', () => {
  it('retains ten direct module imports, both barrels and the original prop vocabulary', () => {
    const direct = { Button: DirectButton, Dialog: DirectDialog, Input: DirectInput, Menu: DirectMenu,
      Popover: DirectPopover, ScrollArea: DirectScrollArea, Select: DirectSelect, Switch: DirectSwitch,
      Tabs: DirectTabs, Tooltip: DirectTooltip };
    for (const name of Object.keys(direct) as (keyof typeof direct)[]) {
      expect(ui[name]).toBe(direct[name]);
      expect(primitive[name]).toBe(direct[name]);
    }
    const children: SelectChildren = 'legacy';
    const size: ButtonSize = 'sm', variant: ButtonVariant = 'ghost';
    const options: readonly SelectOption[] = [{ value: 'id', label: 'Name' }];
    const fixture: [ButtonProps, DialogProps, DialogContentProps, InputProps, MenuContentProps, PopoverContentProps,
      ScrollAreaProps, SelectProps, SwitchProps, TooltipProps] = [
      { size, variant }, { defaultOpen: true, canClose: () => false, children }, { children, backdropClassName: 'scrim' },
      { invalid: true }, { children, align: 'end' }, { children, side: 'left' }, { children, viewportClassName: 'vp' },
      { options, onValueChange: (s: string) => s }, { onCheckedChange: (b: boolean) => b }, { children, content: 'tip' },
    ];
    expect(fixture).toHaveLength(10);
    expect(ui.cn('h-7', 'h-8')).toBe('h-8');
  });

  it('forwards native refs, form attributes, ARIA overrides and text changes', async () => {
    const button = createRef<HTMLButtonElement>(), field = createRef<HTMLInputElement>();
    const press = vi.fn(), changed = vi.fn();
    await mount(<form><ui.Button ref={button} onClick={press}>Save</ui.Button>
      <ui.Input ref={field} name="title" defaultValue="old" aria-label="Title" aria-invalid="grammar" onChange={changed} />
      <ui.Button disabled onClick={press}>Disabled</ui.Button></form>);
    expect(button.current).toBe(slot('button'));
    expect(button.current?.type).toBe('button');
    expect(button.current?.dataset).toMatchObject({ size: 'md', variant: 'secondary' });
    expect(field.current).toBe(slot('input'));
    expect(field.current?.getAttribute('aria-invalid')).toBe('grammar');
    await click(button.current!);
    await click(find('button:disabled'));
    expect(press).toHaveBeenCalledTimes(1);
    await input(field.current!, 'new');
    expect(changed).toHaveBeenCalledTimes(1);
    expect(new FormData(find<HTMLFormElement>('form')).get('title')).toBe('new');
  });

  it('honors IME and canClose before requesting closure (controlled owner may refuse)', async () => {
    const change = vi.fn(), guard = vi.fn(() => false);
    await mount(<ui.Dialog open canClose={guard} onOpenChange={change}><ui.DialogTrigger>Settings</ui.DialogTrigger>
      <ui.DialogContent className="popup" backdropClassName="scrim"><ui.DialogTitle>Settings</ui.DialogTitle>
        <ui.DialogDescription>Draft</ui.DialogDescription><ui.DialogClose>Close</ui.DialogClose>
      </ui.DialogContent></ui.Dialog>);
    expect(slot('dialog-content').classList.contains('popup')).toBe(true);
    expect(slot('dialog-backdrop').classList.contains('scrim')).toBe(true);
    for (const part of ['viewport', 'trigger', 'title', 'description']) expect(slot('dialog-' + part)).toBeTruthy();
    await key(slot('dialog-close'), 'Escape', { isComposing: true });
    expect(change).not.toHaveBeenCalled();
    await click(slot('dialog-close'));
    expect(guard).toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
    guard.mockReturnValue(true);
    await click(slot('dialog-close'));
    expect(change.mock.calls).toEqual([[false]]);
    expect(slot('dialog-content').getAttribute('role')).toBe('dialog');
  });

  it('composes a single MenuTrigger/Button and evaluates stateful item className', async () => {
    const triggerRef = createRef<HTMLButtonElement>(), chosen = vi.fn();
    await mount(<ui.Menu><ui.MenuTrigger ref={triggerRef} render={<ui.Button size="sm" variant="ghost" />}>More</ui.MenuTrigger>
      <ui.MenuContent align="end"><ui.MenuItem disabled onClick={chosen}>Unavailable</ui.MenuItem><ui.MenuSeparator />
        <ui.MenuItem className={s => s.disabled ? 'off' : 'available'} onClick={chosen}>Inspect</ui.MenuItem>
      </ui.MenuContent></ui.Menu>);
    const trigger = slot('menu-trigger');
    expect(document.querySelectorAll('button')).toHaveLength(1);
    expect(trigger).toBe(triggerRef.current);
    await focus(trigger);
    await key(trigger, 'ArrowDown');
    await frames();
    expect(slot('menu-content').getAttribute('role')).toBe('menu');
    expect(slot('menu-separator').getAttribute('role')).toBe('separator');
    await click(slot('menu-item'));
    expect(chosen).not.toHaveBeenCalled();
    await click(find('.available'));
    expect(chosen).toHaveBeenCalledTimes(1);
  });

  it('keeps Select labels separate from IDs and controlled Switch emits just a boolean', async () => {
    const change = vi.fn(), select = vi.fn();
    await mount(<><ui.Select defaultValue="internal" options={[{ label: 'Visible name', value: 'internal' }, { label: 'Other', value: 'other' }]}
      onValueChange={select} ariaLabel="Model" className="anchor" /><ui.Switch checked={false} onCheckedChange={change} ariaLabel="Enabled" /></>);
    expect(slot('select-value').textContent).toBe('Visible name');
    expect(slot('select-trigger').classList.contains('anchor')).toBe(true);
    await click(slot('switch'));
    expect(change.mock.calls).toEqual([[true]]);
    expect(slot('switch').getAttribute('aria-checked')).toBe('false');
    expect(slot('switch-thumb')).toBeTruthy();
    await key(slot('select-trigger'), 'ArrowDown');
    await frames();
    expect(slot('select-list')).toBeTruthy();
    const other = document.querySelectorAll<HTMLElement>('[data-slot="select-item"]')[1]!;
    await click(other);
    expect(select.mock.calls).toEqual([['other']]);
    expect(slot('select-value').textContent).toBe('Other');
  });

  it('leaves popover placement, scroll viewport props and manual tab activation intact', async () => {
    const change = vi.fn();
    await mount(<><ui.Popover defaultOpen><ui.PopoverTrigger>Info</ui.PopoverTrigger>
      <ui.PopoverContent side="left" align="end" className="help"><ui.PopoverClose>Done</ui.PopoverClose></ui.PopoverContent></ui.Popover>
      <ui.ScrollArea className="outside" viewportClassName="inside" viewportProps={{ 'aria-label': 'History', tabIndex: 0 }}>Rows</ui.ScrollArea>
      <ui.Tabs defaultValue="a" onValueChange={change}><ui.TabsList aria-label="Views" activateOnFocus={false}>
        <ui.TabsTrigger value="a">First</ui.TabsTrigger><ui.TabsTrigger value="b">Second</ui.TabsTrigger></ui.TabsList>
        <ui.TabsPanel value="a">One</ui.TabsPanel><ui.TabsPanel value="b">Two</ui.TabsPanel></ui.Tabs></>);
    expect(slot('popover-content').classList.contains('help')).toBe(true);
    expect(slot('popover-positioner')).toBeTruthy();
    await click(slot('popover-close'));
    expect(slot('scroll-area').classList.contains('outside')).toBe(true);
    expect(slot('scroll-area-viewport').classList.contains('inside')).toBe(true);
    const [a, b] = document.querySelectorAll<HTMLElement>('[role="tab"]');
    await focus(a!);
    await key(a!, 'ArrowRight');
    expect(document.activeElement).toBe(b);
    expect(a?.getAttribute('aria-selected')).toBe('true');
    await click(b!);
    expect(b?.getAttribute('aria-selected')).toBe('true');
    expect(document.getElementById(b!.getAttribute('aria-controls')!)?.textContent).toBe('Two');
    expect(change.mock.calls[0]?.[0]).toBe('b');
  });

  it('keeps the old arbitrary-child tooltip anchor without losing the leaf\'s description', async () => {
    function LegacyControl() { return <button aria-describedby="existing">Custom child</button>; }
    await mount(<><span id="existing">Always available</span>
      <ui.TooltipProvider delay={0}><ui.Tooltip content="Extra help"><LegacyControl /></ui.Tooltip></ui.TooltipProvider></>);
    const button = find('button');
    await focus(button);
    await frames();
    expect(button.getAttribute('aria-describedby')?.split(' ')).toEqual(['existing', slot('tooltip-content').id]);
    await key(button, 'Escape');
    await frames();
    expect(button.getAttribute('aria-describedby')).toBe('existing');
    expect(document.activeElement).toBe(button);
  });

  it('anchors Tooltip focus and accessible description on the real control', async () => {
    await mount(<ui.TooltipProvider delay={0}><ui.Tooltip content="Details" className="tip">
      <ui.Button>Inspect</ui.Button></ui.Tooltip></ui.TooltipProvider>);
    const trigger = slot('tooltip-trigger');
    expect(trigger.tagName).toBe('BUTTON');
    await focus(trigger);
    await frames();
    const popup = slot('tooltip-content');
    expect(popup.textContent).toBe('Details');
    expect(popup.classList.contains('tip')).toBe(true);
    expect(trigger.getAttribute('aria-describedby')?.split(' ')).toContain(popup.id);
    expect(document.activeElement).toBe(trigger);
  });
});
