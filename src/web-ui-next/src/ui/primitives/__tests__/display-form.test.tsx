import { act, createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import * as U from '@/ui';
import { click, find, focus, input, key, mount, slot } from './harness';

describe('display and form primitives', () => {
  it('keeps badges, headings, avatars, separators and keyboard hints static and named', async () => {
    const heading = createRef<HTMLHeadingElement>();
    await mount(<U.Card variant="outlined"><U.CardHeader><U.CardTitle level={2} ref={heading}>People</U.CardTitle>
      <U.CardDescription>Members</U.CardDescription></U.CardHeader><U.CardContent>
        <U.Avatar label="Ada" size="sm"><U.AvatarImage src="unavailable.png" /><U.AvatarFallback>A</U.AvatarFallback></U.Avatar>
        <U.Badge tone="success" icon={<i />}>Ready</U.Badge><U.Separator />
        <U.Separator decorative={false} orientation="vertical" />
      </U.CardContent><U.CardFooter><U.Kbd title="Control and K">Ctrl K</U.Kbd></U.CardFooter></U.Card>);
    expect(slot('card').dataset.variant).toBe('outlined');
    expect(heading.current?.tagName).toBe('H2');
    expect(slot('card-description').textContent).toBe('Members');
    for (const part of ['card-header', 'card-content', 'card-footer', 'card-title']) expect(slot(part)).toBeTruthy();
    expect(slot('avatar').getAttribute('aria-label')).toBe('Ada');
    expect(slot('avatar-fallback').getAttribute('aria-hidden')).toBe('true');
    expect(slot('avatar').getAttribute('role')).toBe('img');
    expect(slot('badge').dataset.tone).toBe('success');
    expect(slot('badge-icon').getAttribute('aria-hidden')).toBe('true');
    expect(slot('badge-label').textContent).toBe('Ready');
    expect(slot('separator').getAttribute('aria-hidden')).toBe('true');
    expect(find('[role="separator"]').getAttribute('aria-orientation')).toBe('vertical');
    expect(slot('kbd').tagName).toBe('KBD');
    expect(document.querySelector('button, [tabindex]')).toBeNull();
  });

  it('shows fallback on failure, with a single accessible image name when loaded', async () => {
    await mount(<U.Avatar label="Ada"><U.AvatarImage src="portrait.png" keepMounted />
      <U.AvatarFallback>A</U.AvatarFallback></U.Avatar>);
    const image = slot<HTMLImageElement>('avatar-image');
    await act(async () => { image.dispatchEvent(new Event('load')); });
    expect(image.alt).toBe('');
    expect(slot('avatar').getAttribute('aria-label')).toBe('Ada');
    expect(document.querySelector('[data-slot="avatar-fallback"]')).toBeNull();
    await act(async () => { image.dispatchEvent(new Event('error')); });
    expect(image.getAttribute('aria-hidden')).toBe('true');
    expect(slot('avatar-fallback').textContent).toBe('A');
  });

  it('preserves real table/header relationships and keeps horizontal overflow local', async () => {
    await mount(<U.Table density="comfortable" stickyHeader className="report" viewportClassName="scroll">
      <U.TableCaption>Usage</U.TableCaption><U.TableHeader><U.TableRow><U.TableHead sort="ascending">
        <U.Button>Sort by name</U.Button></U.TableHead></U.TableRow></U.TableHeader>
      <U.TableBody><U.TableRow><U.TableHead scope="row">Ada</U.TableHead><U.TableCell>7</U.TableCell></U.TableRow></U.TableBody>
      <U.TableFooter><U.TableRow><U.TableCell colSpan={2}>Total</U.TableCell></U.TableRow></U.TableFooter></U.Table>);
    expect(slot('table-viewport').classList.contains('scroll')).toBe(true);
    expect(slot('table').classList.contains('report')).toBe(true);
    expect(slot('table').dataset.density).toBe('comfortable');
    expect(slot('table-caption').tagName).toBe('CAPTION');
    expect(slot('table-head').getAttribute('scope')).toBe('col');
    expect(slot('table-head').getAttribute('aria-sort')).toBe('ascending');
    expect(find('tbody th').getAttribute('scope')).toBe('row');
    for (const [name, tag] of [['header', 'THEAD'], ['body', 'TBODY'], ['footer', 'TFOOT'], ['row', 'TR'], ['cell', 'TD']] as const) {
      expect(slot('table-' + name).tagName).toBe(tag);
    }
    expect(document.querySelector('[role="grid"], td[tabindex]')).toBeNull();
  });

  it('uses one checkbox form value, supports mixed state, and respects refused or disabled changes', async () => {
    const change = vi.fn();
    const tree = (disabled: boolean) => <form><U.Checkbox aria-label="All" name="flags" value="ok"
      checked={false} indeterminate disabled={disabled} onCheckedChange={change}><U.CheckboxIndicator /></U.Checkbox></form>;
    const view = await mount(tree(false));
    expect(slot('checkbox').getAttribute('aria-checked')).toBe('mixed');
    expect(slot('checkbox-indicator')).toBeTruthy();
    await click(slot('checkbox'));
    expect(change.mock.calls).toEqual([[true]]);
    expect(slot('checkbox').getAttribute('aria-checked')).toBe('mixed');
    expect(new FormData(find<HTMLFormElement>('form')).getAll('flags')).toEqual([]);
    await view.render(tree(true));
    await click(slot('checkbox'));
    expect(change).toHaveBeenCalledTimes(1);
    await view.render(<form key="new"><label><U.Checkbox defaultChecked name="flags" value="ok" />Publish</label></form>);
    expect(new FormData(find<HTMLFormElement>('form')).getAll('flags')).toEqual(['ok']);
    await click(slot('checkbox'));
    expect(new FormData(find<HTMLFormElement>('form')).has('flags')).toBe(false);
  });

  it('does not hijack textarea editing or discard error descriptions', async () => {
    const change = vi.fn();
    await mount(<><U.Textarea aria-label="Draft" defaultValue="one" invalid aria-describedby="error" onChange={change} />
      <span id="error">Required</span></>);
    const field = slot<HTMLTextAreaElement>('textarea');
    expect(field.rows).toBe(3);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    await input(field, 'two\nlines');
    expect(field.value).toBe('two\nlines');
    expect(change).toHaveBeenCalledTimes(1);
    expect(field.getAttribute('aria-describedby')).toBe('error');
  });

  it('clamps progress in the displayed range and exposes no percentage for an unknown value', async () => {
    const tree = (value: number | null) => <U.Progress value={value} max={50}><U.ProgressLabel>Indexing</U.ProgressLabel>
      <U.ProgressTrack><U.ProgressIndicator /></U.ProgressTrack></U.Progress>;
    const view = await mount(tree(76));
    const bar = slot('progress');
    expect(bar.getAttribute('aria-labelledby')).toBe(slot('progress-label').id);
    expect(bar.getAttribute('aria-valuenow')).toBe('50');
    expect(slot('progress-indicator').style.width).toBe('100%');
    await view.render(tree(-2));
    expect(bar.getAttribute('aria-valuenow')).toBe('0');
    await view.render(tree(null));
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    expect(slot('progress-indicator').hasAttribute('data-indeterminate')).toBe(true);
  });

  it('exposes one named slider thumb, keyboard steps and separate commit/change callbacks', async () => {
    const move = vi.fn(), commit = vi.fn();
    const tree = (disabled: boolean) => <U.Slider ariaLabel="Budget" aria-valuetext="tokens" min={10} max={100} step={2}
      value={24} largeStep={12} disabled={disabled} onValueChange={move} onValueCommitted={commit} />;
    const view = await mount(tree(false));
    const thumb = find<HTMLInputElement>('input[type=range]');
    expect(thumb.getAttribute('aria-label')).toBe('Budget');
    expect(thumb.getAttribute('aria-valuetext')).toBe('tokens');
    for (const part of ['control', 'track', 'indicator', 'thumb']) expect(slot('slider-' + part)).toBeTruthy();
    await focus(thumb);
    await key(thumb, 'ArrowRight');
    expect(move.mock.calls).toEqual([[26]]);
    expect(commit.mock.calls).toEqual([[26]]);
    expect(thumb.value).toBe('24'); // controlled: owner didn't accept change
    await key(thumb, 'End');
    expect(move).toHaveBeenLastCalledWith(100);
    await key(thumb, 'Home');
    expect(move).toHaveBeenLastCalledWith(10);
    await view.render(tree(true));
    expect(thumb.disabled).toBe(true);
  });
});
