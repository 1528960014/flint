import { act, createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as U from '@/ui';
import { click, find, focus, input, key, mount, slot } from './harness';

describe.each(['normal', 'system', 'app'])('control contracts · %s motion', policy => {
  beforeEach(() => {
    if (policy === 'system') vi.spyOn(window, 'matchMedia').mockImplementation(query =>
      Object.assign(new EventTarget(), { media: query, matches: query.includes('reduced-motion') }) as MediaQueryList);
    if (policy === 'app') document.documentElement.dataset.flintReducedMotion = 'reduce';
  });
  afterEach(async () => { await act(async () => { delete document.documentElement.dataset.flintReducedMotion; }); vi.restoreAllMocks(); });

  it('keeps the named native submitter and its sizing label across pending, refusal and retry', async () => {
    const submit = vi.fn(), button = createRef<HTMLButtonElement>();
    const form = (loading: boolean, unavailable = false) => <form onSubmit={e => { e.preventDefault(); submit(); }}>
      <U.Button type="submit" ref={button} loading={loading} aria-disabled={unavailable}>保存草稿</U.Button></form>;
    const view = await mount(form(false));
    const host = button.current!;
    await click(host);
    await view.render(form(true));
    expect(button.current).toBe(host);
    expect(host.disabled).toBe(true);
    expect(host.getAttribute('aria-busy')).toBe('true');
    expect(slot('button-label').textContent).toBe('保存草稿');
    expect(slot('busy-mark').getAttribute('aria-hidden')).toBe('true');
    await click(host);
    await view.render(form(false, true));
    await focus(host); await click(host);
    expect(document.activeElement).toBe(host);
    expect(submit).toHaveBeenCalledTimes(1);
    await view.render(form(false)); await click(host);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it.each(['input', 'textarea', 'command-input'] as const)('%s: IME owns confirm, candidate arrows, Escape and shortcuts, not the next Enter', async name => {
    const down = vi.fn(), up = vi.fn(), capture = vi.fn(), outer = vi.fn(), execute = vi.fn();
    const props = { 'aria-label': '草稿', onKeyDown: down, onKeyUp: up, onKeyDownCapture: capture };
    await mount(<div onKeyDown={outer}>{name === 'input' ? <U.Input {...props} /> : name === 'textarea' ? <U.Textarea {...props} /> :
      <U.Command items={[]} onExecute={execute}><U.CommandInput {...props} /><U.CommandList>{null}</U.CommandList></U.Command>}</div>);
    const node = slot(name);
    await focus(node);
    await act(async () => { node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    for (const k of ['Escape', 'ArrowDown', 'k']) await key(node, k, { ctrlKey: k === 'k' });
    const confirm = new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', cancelable: true });
    await act(async () => {
      node.dispatchEvent(confirm);
      node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文' }));
      node.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Enter' }));
    });
    expect(confirm.defaultPrevented).toBe(false);
    await key(node, 'Enter', { isComposing: true });
    await key(node, 'Enter', { keyCode: 229 });
    for (const handler of [down, up, capture, outer, execute]) expect(handler).not.toHaveBeenCalled();
    await key(node, 'Enter');
    expect(capture).toHaveBeenCalledTimes(1);
    expect(down).toHaveBeenCalledTimes(1);
    expect(up).toHaveBeenCalledTimes(1);
  });

  it('cancels only the implicit form activation from this composition key (including external submitters)', async () => {
    const submit = vi.fn(), activated = vi.fn();
    await mount(<><form id="draft" onSubmit={e => { e.preventDefault(); submit(); }}><U.Input aria-label="查找" /></form>
      <button type="submit" form="draft" onClick={activated}>查找</button></>);
    const node = slot('input'), form = find('form'), button = find('button');
    await act(async () => {
      node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      button.click(); // HTML implicit activation is a detail=0 click
      expect(form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))).toBe(false);
      node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      node.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
      expect(activated).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      // No timeout needed before a new confirmed Enter's default activation.
      node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      button.click();
    });
    expect(activated).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it.each(['input', 'textarea'] as const)('%s: async validation preserves the editing node, caret, value and both descriptions', async name => {
    const Field = name === 'input' ? U.Input : U.Textarea;
    const tree = (loading: boolean, error?: string) => <><span id="hint">本机路径</span>
      <U.FieldFeedback loading={loading} error={error} describedBy="hint">{state =>
        <Field {...state} aria-label="路径" defaultValue="draft" />}</U.FieldFeedback></>;
    const view = await mount(tree(false));
    const node = slot<HTMLInputElement | HTMLTextAreaElement>(name);
    await focus(node); await input(node, '目录/workspace');
    node.setSelectionRange(2, 4);
    await view.render(tree(true));
    expect(slot('busy-mark')).toBeTruthy();
    expect(node.getAttribute('aria-busy')).toBe('true');
    await view.render(tree(false, '找不到此目录，请检查路径。'));
    expect(node.getAttribute('aria-invalid')).toBe('true');
    expect(node.getAttribute('aria-describedby')?.split(' ')).toEqual(['hint', slot('field-error').id]);
    expect(document.activeElement).toBe(node);
    expect([node.selectionStart, node.selectionEnd]).toEqual([2, 4]);
    expect(node.value).toBe('目录/workspace');
    await view.render(tree(false));
    expect(node.getAttribute('aria-describedby')).toBe('hint');
    expect(node.hasAttribute('aria-invalid')).toBe(false);
  });

  it('never toggles a rejected switch/checkbox optimistically; accepted values update their marks', async () => {
    const save = vi.fn();
    const tree = (checked: boolean, disabled = false) => <form><U.Switch checked={checked} disabled={disabled} name="s"
      ariaLabel="自动保存" onCheckedChange={save} /><U.Checkbox checked={checked} disabled={disabled} name="c" aria-label="选中" onCheckedChange={save} /></form>;
    const view = await mount(tree(false));
    const mark = slot('switch-thumb'), check = slot('checkbox-indicator');
    for (const s of ['switch', 'checkbox']) await click(slot(s));
    expect(save.mock.calls).toEqual([[true], [true]]);
    expect(mark.style.getPropertyValue('--flint-mark')).toBe('0');
    expect(check.hasAttribute('data-unchecked')).toBe(true);
    await view.render(tree(true, true));
    expect(slot('switch-thumb')).toBe(mark);
    expect(slot('checkbox-indicator')).toBe(check);
    expect(mark.style.getPropertyValue('--flint-mark')).toBe('1');
    expect(check.hasAttribute('data-checked')).toBe(true);
    for (const s of ['switch', 'checkbox']) await click(slot(s));
    expect(save).toHaveBeenCalledTimes(2);
    expect([...new FormData(find<HTMLFormElement>('form')).keys()]).toEqual([]);
  });

  it('keeps slider movement on its face, description and key commits on its real range input', async () => {
    const commit = vi.fn();
    await mount(<><U.Slider ariaLabel="速度" aria-describedby="units" aria-invalid aria-valuetext="20 秒" defaultValue={20}
      orientation="vertical" onValueCommitted={commit} /><span id="units">秒</span></>);
    const range = find<HTMLInputElement>('input[type=range]');
    expect(range.getAttribute('aria-describedby')).toBe('units');
    expect(range.getAttribute('aria-invalid')).toBe('true');
    expect(slot('slider-face').getAttribute('aria-hidden')).toBe('true');
    await focus(range); await key(range, 'PageUp'); await key(range, 'End');
    expect(commit.mock.calls).toEqual([[30], [100]]);
    expect(document.activeElement).toBe(range);
  });

  it('distinguishes empty, waiting, unavailable and unselected values in one Select trigger', async () => {
    const tree = (options: U.SelectOption[], loading = false, value?: string) =>
      <U.Select ariaLabel="模型" options={options} value={value} placeholder="请选择" emptyLabel="当前空间没有模型" loading={loading} />;
    const view = await mount(tree([]));
    const anchor = slot<HTMLButtonElement>('select-trigger');
    expect(anchor.disabled).toBe(true);
    expect(anchor.textContent).toBe('当前空间没有模型');
    await view.render(tree([], true));
    expect(anchor.getAttribute('aria-busy')).toBe('true');
    expect(anchor.textContent).not.toContain('没有模型');
    const options = [{ value: 'opaque-id', label: '研究笔记' }];
    await view.render(tree(options));
    expect(anchor.textContent).toBe('请选择');
    expect(anchor.disabled).toBe(false);
    // New controlled select: no uncontrolled/controlled transition.
    await view.render(<U.Select key="controlled" ariaLabel="模型" options={options} value="missing-id" />);
    expect(slot('select-value').textContent).toBe('原选项已不可用');
  });

  it('uses native option, fieldset and submission semantics, never submits the no-options label', async () => {
    const tree = (empty: boolean, disabled?: boolean) => <form><fieldset disabled={disabled}><label>区域
      <U.NativeSelect name="area" defaultValue="west" emptyLabel="无可用区域">{empty ? null :
        <optgroup label="位置"><option disabled value="east">东</option><option value="west">西</option></optgroup>}</U.NativeSelect>
    </label></fieldset></form>;
    const view = await mount(tree(true));
    const form = find<HTMLFormElement>('form');
    expect(new FormData(form).has('area')).toBe(false);
    const picker = slot<HTMLSelectElement>('native-select');
    expect(picker.disabled).toBe(true);
    expect(picker.selectedOptions[0]?.label).toBe('无可用区域');
    await view.render(tree(false, true));
    expect(new FormData(form).has('area')).toBe(false);
    await view.render(tree(false));
    expect(new FormData(form).get('area')).toBe('west');
  });

  it('keeps static, absent and indeterminate distinct; exposes full strings and only real tab stops', async () => {
    const long = 'long/workspace/path/'.repeat(8);
    const tree = (empty: boolean) => <><U.Badge>{empty ? '' : long}</U.Badge><U.Kbd>{empty ? '' : 'Ctrl + Shift + K'}</U.Kbd>
      <U.Card><U.CardHeader><U.CardTitle>{long}</U.CardTitle></U.CardHeader><U.CardFooter><U.Button>打开</U.Button></U.CardFooter></U.Card>
      <U.Avatar label={long}><U.AvatarFallback>研</U.AvatarFallback></U.Avatar>
      <U.Progress aria-label="索引" value={empty ? null : 0} /><U.Separator decorative={false} />
      <U.ScrollArea viewportProps={{ 'aria-label': '文档' }}>{long}</U.ScrollArea>
      <U.Table><U.TableCaption>资料</U.TableCaption><U.TableBody><U.TableRow><U.TableCell colSpan={2}>{empty ? '没有匹配项' : long}</U.TableCell></U.TableRow></U.TableBody></U.Table></>;
    const view = await mount(tree(false));
    for (const s of ['badge-label', 'card-title', 'scroll-area-viewport', 'table-cell']) expect(slot(s).textContent).toBe(long);
    for (const s of ['kbd', 'badge', 'avatar', 'separator', 'progress', 'table-cell', 'card']) expect(slot(s).tabIndex).toBe(-1);
    expect(slot('avatar').getAttribute('aria-label')).toBe(long);
    expect(slot('progress').getAttribute('aria-valuenow')).toBe('0');
    expect(slot('card-footer').querySelectorAll('button')).toHaveLength(1);
    await view.render(tree(true));
    expect(document.querySelector('kbd,[data-slot=badge]')).toBeNull();
    expect(slot('progress').hasAttribute('aria-valuenow')).toBe(false);
    expect(slot('table-cell').textContent).toBe('没有匹配项');
  });
});
