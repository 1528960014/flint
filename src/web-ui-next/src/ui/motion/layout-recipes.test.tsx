import { act, createRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { click, find, focus, frames, mount } from '../primitives/__tests__/harness';
import { DragRelease, PressScale } from './GestureRecipes';
import { LayoutList, SharedElement, SpringPill } from './LayoutRecipes';
import { MotionProvider } from './MotionProvider';

const attribute = 'data-flint-reduced-motion';

async function show(children: ReactNode) {
  const wrap = (tree: ReactNode) => <MotionProvider features="max">{tree}</MotionProvider>;
  const view = await mount(wrap(children));
  await act(async () => { await vi.dynamicImportSettled(); });
  return { ...view, update: (next: ReactNode) => view.render(wrap(next)) };
}

function list(ids: string[]) {
  return <LayoutList items={ids.map(id => ({ id }))} getKey={row => row.id}
    renderItem={row => <input aria-label={row.id} defaultValue={row.id} />} />;
}

function pointer(node: HTMLElement, type: string, x = 0, y = 0, id = 5) {
  return act(async () => {
    node.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, isPrimary: true, pointerId: id, button: 0, clientX: x, clientY: y,
    }));
  });
}

function key(node: HTMLElement, type: string, value: string) {
  return act(async () => {
    const ev = new KeyboardEvent(type, { bubbles: true, cancelable: true, key: value });
    expect(node.dispatchEvent(ev)).toBe(true); // The recipe never cancels native activation.
  });
}

function transform(node: HTMLElement, name: 'scale' | 'translateX' | 'translateY') {
  const value = new RegExp(name + '\\(([-.\\d]+)').exec(node.style.transform)?.[1];
  return value === undefined ? (name === 'scale' ? 1 : 0) : Number(value);
}

function faceScale(button: HTMLElement) {
  // The painted face can move, but never shrink the accessible hit box.
  expect(button.style.transform).toBe('');
  return transform(find('[data-slot="press-scale-face"]', button), 'scale');
}

function captureOn(node: HTMLElement) {
  let captured: number | null = null;
  const release = vi.fn((id: number) => { if (id === captured) captured = null; });
  Object.assign(node, {
    setPointerCapture: (id: number) => { captured = id; },
    hasPointerCapture: (id: number) => captured === id,
    releasePointerCapture: release,
  });
  return release;
}

async function eventually(check: () => void) {
  // A waitFor timeout must not leave an unfinished React act scope in the next test.
  const deadline = performance.now() + 2000;
  for (;;) {
    await frames();
    try { check(); return; }
    catch (error) { if (performance.now() >= deadline) throw error; }
  }
}

afterEach(async () => {
  await act(async () => { document.documentElement.removeAttribute(attribute); });
  vi.restoreAllMocks();
});

describe('layout recipes', () => {
  it('preserves the keyed control, its draft and focus across reorder; reclaims a reversing exit', async () => {
    const view = await show(list(['a', 'b', 'c']));
    const b = find<HTMLInputElement>('[aria-label="b"]');
    b.value = 'draft';
    await focus(b);
    await view.update(list(['c', 'a', 'b', 'd']));
    expect(find('[aria-label="b"]')).toBe(b);
    expect(b.value).toBe('draft');
    expect(document.activeElement).toBe(b);
    const row = b.parentElement!;
    // JSDOM has no layout; provide a box for Motion's real popLayout measurement.
    Object.assign(row.style, { width: '100px', height: '24px' });
    await view.update(list(['c', 'a', 'd']));
    expect(row.getAttribute('aria-hidden')).toBe('true');
    expect(row.hasAttribute('inert')).toBe(true);
    expect(row.dataset.motionPopId).toBeTruthy();
    expect(document.activeElement).toBe(find('[aria-label="d"]'));
    await view.update(list(['b', 'd', 'a']));
    expect(find('[aria-label="b"]')).toBe(b);
    expect(row.hasAttribute('inert')).toBe(false);
    expect(row.dataset.motionPopId).toBeUndefined();
    await eventually(() => expect(view.host.querySelectorAll('li')).toHaveLength(3));
    expect(Array.from(view.host.querySelectorAll('input'), el => el.getAttribute('aria-label'))).toEqual(['b', 'd', 'a']);
  });

  it('leaves the empty list focused after the last row exits', async () => {
    const view = await show(list(['only']));
    await focus(find('input'));
    await view.update(list([]));
    expect(document.activeElement).toBe(find('ul'));
    await eventually(() => expect(view.host.querySelector('li')).toBeNull());
  });

  it('shows inserts and removes exits without a loaded motion renderer', async () => {
    const view = await mount(list(['a']));
    await view.render(list(['a', 'new']));
    expect(find('[aria-label="new"]').parentElement?.style.opacity).not.toBe('0');
    await view.render(list(['new']));
    expect(view.host.querySelector('[aria-label="a"]')).toBeNull();
  });

  it('settles an entering row mid-flight and never waits on an exit while reduced', async () => {
    const view = await show(list(['a']));
    await view.update(list(['a', 'b']));
    const row = find('[aria-label="b"]').parentElement!;
    expect(Number(row.style.opacity)).toBeLessThan(1);
    await act(async () => { document.documentElement.setAttribute(attribute, 'reduce'); });
    await frames();
    expect(Number(row.style.opacity)).toBe(1);
    expect(transform(row, 'translateY')).toBe(0);
    await view.update(list(['a']));
    expect(!row.isConnected || row.hidden).toBe(true);
    await eventually(() => expect(row.isConnected).toBe(false));
  });

  it('stops a real layout projection on reduce and animates only the next move after resume', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(Number(this.dataset.left ?? 0), 20, 80, 32);
    });
    const card = (left: number) => <SharedElement layoutId="reader" data-left={left}>
      <input aria-label="Draft" />
    </SharedElement>;
    document.documentElement.setAttribute(attribute, 'reduce');
    const view = await show(card(10));
    const node = find('[data-slot="shared-element"]');
    const input = find('input');
    await focus(input);
    await view.update(card(90));
    await frames();
    const moving = () => Number(/translate3d\(([-.\d]+)px,/.exec(node.style.transform)?.[1] ?? 0) !== 0;
    expect(moving()).toBe(false);
    await act(async () => { document.documentElement.removeAttribute(attribute); });
    await frames();
    expect(moving()).toBe(false);
    await view.update(card(200));
    await eventually(() => expect(moving()).toBe(true));
    await act(async () => { document.documentElement.setAttribute(attribute, 'reduce'); });
    await frames();
    expect(moving()).toBe(false);
    expect(document.activeElement).toBe(input);
    await view.unmount();
  });

  it.each(['visible', 'empty', 'offscreen'])('hands off a shared cover from a %s source', async source => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.side === 'shelf' && source === 'empty') return new DOMRect();
      if (this.dataset.side === 'shelf' && source === 'offscreen') return new DOMRect(-300, 30, 60, 60);
      return new DOMRect(this.dataset.side === 'reader' ? 240 : 20, 30, 60, 60);
    });
    const cover = (side: string) => <SharedElement key={side} data-side={side} layoutId="cover" />;
    const view = await show(cover('shelf'));
    await frames();
    await view.update(cover('reader'));
    await frames();
    const node = find('[data-side="reader"]');
    expect(/translate3d/.test(node.style.transform)).toBe(source === 'visible');
  });

  it('never projects between document coordinate systems', async () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    const win = frame.contentDocument!.defaultView!;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 60, 60));
    vi.spyOn(win.HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(300, 40, 60, 60));
    const view = await show(<SharedElement layoutId="portal-cover" />);
    await frames();
    await view.update(createPortal(<SharedElement layoutId="portal-cover" />, win.document.body));
    await frames();
    expect(find('[data-slot="shared-element"]', win.document).style.transform).not.toContain('translate3d');
    await view.unmount();
  });

  it('hands off just the decoration, and keeps card content and actions mounted', async () => {
    const tree = (selected: string) => <SharedElement layoutId="card-7" layout="position">
      {['a', 'b', 'c'].map(id => <button type="button" key={id} aria-pressed={selected === id}>
        <SpringPill layoutId="group-7-selection" active={selected === id} />{id}
      </button>)}
    </SharedElement>;
    const view = await show(tree('a'));
    const first = find('button');
    await focus(first);
    for (const selected of ['b', 'c', 'a']) {
      await view.update(tree(selected));
      expect(view.host.querySelectorAll('[data-slot="spring-pill"]')).toHaveLength(1);
      const pill = find('[data-slot="spring-pill"]');
      expect(pill.parentElement?.textContent).toBe(selected);
      expect(pill.getAttribute('aria-hidden')).toBe('true');
      expect(pill.style.pointerEvents).toBe('none');
      expect(document.activeElement).toBe(first);
    }
    await act(async () => { document.documentElement.setAttribute(attribute, 'reduce'); });
    await view.update(tree('c'));
    expect(find('[aria-pressed="true"]').textContent).toBe('c');
    expect(find('[data-slot="spring-pill"]').style.transform).not.toMatch(/translate|scale/);
    expect(document.activeElement).toBe(first);
  });
});

describe('native press feedback', () => {
  it.each([' ', 'Enter'])('tracks %j, leaves default key handling alone and forwards native form events', async activationKey => {
    const ref = createRef<HTMLButtonElement>();
    const onClick = vi.fn();
    const onKeyDown = vi.fn();
    const onSubmit = vi.fn();
    const view = await show(<form onSubmit={e => { e.preventDefault(); onSubmit(); }}>
      <PressScale ref={ref} type="submit" pressedScale={0.94} onClick={onClick} onKeyDown={onKeyDown}>Run</PressScale>
    </form>);
    const button = find<HTMLButtonElement>('button');
    expect(ref.current).toBe(button);
    expect(view.host.querySelectorAll('button')).toHaveLength(1);
    await focus(button);
    await key(button, 'keydown', activationKey);
    await eventually(() => expect(faceScale(button)).toBeLessThan(0.99));
    await key(button, 'keyup', activationKey);
    await eventually(() => expect(faceScale(button)).toBe(1));
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(onClick).not.toHaveBeenCalled(); // No synthetic second click.
    await click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('cancels a press, ignores a secondary pointer and resets on disable without changing the host', async () => {
    const onClick = vi.fn();
    const canceled = vi.fn();
    const tree = (disabled = false) => <PressScale disabled={disabled} onClick={onClick} onPointerCancel={canceled}>Run</PressScale>;
    const view = await show(tree());
    const button = find<HTMLButtonElement>('button');
    expect(button.type).toBe('button');
    await pointer(button, 'pointerdown');
    await pointer(button, 'pointerup', 0, 0, 42);
    await eventually(() => expect(faceScale(button)).toBeLessThan(1));
    await pointer(button, 'pointercancel');
    expect(canceled).toHaveBeenCalledOnce();
    await eventually(() => expect(faceScale(button)).toBe(1));
    await pointer(button, 'pointerdown');
    await eventually(() => expect(faceScale(button)).toBeLessThan(1));
    await view.update(tree(true));
    await eventually(() => expect(faceScale(button)).toBe(1));
    await pointer(button, 'pointerdown');
    await click(button);
    expect(button.disabled).toBe(true);
    expect(onClick).not.toHaveBeenCalled();
    expect(view.host.firstElementChild).toBe(button);
    await view.update(tree());
    await frames();
    expect(faceScale(button)).toBe(1);
  });
});

describe('drag and release', () => {
  it('tracks the pointer directly on the chosen axis, bounds stretch and allows a re-grab during return', async () => {
    const view = await show(<DragRelease axis="x"><span>Handle</span></DragRelease>);
    const node = find('[data-slot="drag-release"]');
    const release = captureOn(node);
    await pointer(node, 'pointerdown', 40, 10);
    await pointer(node, 'pointermove', 51, 70);
    await eventually(() => expect(transform(node, 'translateX')).toBe(11));
    expect(transform(node, 'translateY')).toBe(0);
    await pointer(node, 'pointermove', 540, 70);
    await eventually(() => expect(transform(node, 'translateX')).toBeGreaterThan(16));
    expect(transform(node, 'translateX')).toBeLessThan(32);
    await pointer(node, 'pointerup', 540, 70);
    expect(release).toHaveBeenCalledWith(5);
    await frames();
    await pointer(node, 'pointerdown', 80, 0);
    await frames();
    const caught = transform(node, 'translateX');
    expect(caught).toBeGreaterThan(0);
    await pointer(node, 'pointermove', 80, 0);
    await frames();
    expect(transform(node, 'translateX')).toBeCloseTo(caught, 3);
    await pointer(node, 'pointermove', 79, 0);
    await eventually(() => expect(transform(node, 'translateX')).toBeCloseTo(caught - 1, 3));
    await pointer(node, 'lostpointercapture');
    await eventually(() => expect(transform(node, 'translateX')).toBe(0));
    await view.unmount();
  });

  it('drops capture on app reduce or unmount, immediately settles, and does not replay on resume', async () => {
    const view = await show(<DragRelease axis="y"><button type="button">Alternative</button></DragRelease>);
    const node = find('[data-slot="drag-release"]');
    const release = captureOn(node);
    await pointer(find('button'), 'pointerdown');
    expect(node.hasPointerCapture(5)).toBe(false);
    await pointer(node, 'pointerdown');
    await pointer(node, 'pointermove', 20, 8);
    await eventually(() => expect(transform(node, 'translateY')).toBe(8));
    await act(async () => { document.documentElement.setAttribute(attribute, 'reduce'); });
    expect(release).toHaveBeenCalledOnce();
    await eventually(() => expect(transform(node, 'translateY')).toBe(0));
    await pointer(node, 'pointerdown');
    expect(node.hasPointerCapture(5)).toBe(false);
    await act(async () => { document.documentElement.removeAttribute(attribute); });
    await pointer(node, 'pointermove', 0, 10);
    await frames();
    expect(transform(node, 'translateY')).toBe(0);
    await pointer(node, 'pointerdown');
    await pointer(node, 'pointermove', 0, -10);
    await eventually(() => expect(transform(node, 'translateY')).toBe(-10));
    await view.unmount();
    expect(release).toHaveBeenCalledTimes(2);
    expect(node.hasPointerCapture(5)).toBe(false);
  });

  it('stops a held keyboard press on live system reduce; unmount removes pending interaction cleanup', async () => {
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.spyOn(window, 'matchMedia').mockReturnValue(media as MediaQueryList);
    const listen = vi.spyOn(window, 'addEventListener');
    const unlisten = vi.spyOn(window, 'removeEventListener');
    const view = await show(<PressScale>Run</PressScale>);
    const node = find('button');
    await key(node, 'keydown', ' ');
    await eventually(() => expect(faceScale(node)).toBeLessThan(1));
    await act(async () => { media.matches = true; media.dispatchEvent(new Event('change')); });
    await eventually(() => expect(faceScale(node)).toBe(1));
    await act(async () => { media.matches = false; media.dispatchEvent(new Event('change')); });
    await frames();
    expect(faceScale(node)).toBe(1);
    await pointer(node, 'pointerdown');
    await view.unmount();
    for (const call of listen.mock.calls.filter(([type]) => type === 'blur')) {
      expect(unlisten.mock.calls).toContainEqual(call);
    }
  });
});
