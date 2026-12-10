import { domAnimation, LazyMotion, visualElementStore } from 'motion/react';
import { act, createRef, StrictMode } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { focus, mount } from '../primitives/__tests__/harness';
import { springPresets, type SpringPresetName } from './presets';
import { SpringPresence, type PresencePreset, type SpringPresenceProps } from './SpringPresence';

// Motion captures requestAnimationFrame at import time. Only fake the clock;
// all spring integration, retargeting, rendering and completion are real.
vi.hoisted(() => vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] }));
afterAll(() => vi.useRealTimers());

const attribute = 'data-flint-reduced-motion';
const panel = (present: boolean, props: Partial<SpringPresenceProps> = {}) =>
  <SpringPresence present={present} {...props}><input aria-label="Draft" defaultValue="draft" /></SpringPresence>;
const ready = (present: boolean, props?: Partial<SpringPresenceProps>) =>
  <LazyMotion features={domAnimation} strict>{panel(present, props)}</LazyMotion>;
const slot = (root: HTMLElement) => root.querySelector<HTMLDivElement>('[data-slot="spring-presence"]')!;

async function frames(count = 1) {
  await act(async () => {
    for (let i = 0; i < count; i++) {
      vi.advanceTimersToNextFrame();
      await Promise.resolve();
    }
  });
}

function coord(node: HTMLElement, axis: 'translateX' | 'translateY' | 'scale') {
  const arg = node.style.transform.split(axis + '(')[1];
  return arg ? parseFloat(arg) : axis === 'scale' ? 1 : 0;
}
function opacity(node: HTMLElement) { return Number(node.style.opacity || '1'); }
function atRest(node: HTMLElement) {
  expect(opacity(node)).toBe(1);
  expect(coord(node, 'translateX')).toBe(0);
  expect(coord(node, 'translateY')).toBe(0);
  expect(coord(node, 'scale')).toBe(1);
  expect(['', 'none', 'blur(0px)']).toContain(node.style.filter);
  expect(node.hasAttribute('inert')).toBe(false);
}

afterEach(async () => {
  await act(async () => { document.documentElement.removeAttribute(attribute); });
  vi.restoreAllMocks();
});

describe('SpringPresence static paths', () => {
  it('renders usable server HTML and hydrates the same focused control without a belated entry', async () => {
    const tree = ready(true, { initial: true, preset: 'command' });
    const host = document.body.appendChild(document.createElement('div'));
    host.innerHTML = renderToString(tree);
    const node = slot(host);
    atRest(node);
    const input = node.querySelector('input')!;
    input.focus();
    input.value = 'typed before hydration';
    const root = await act(async () => hydrateRoot(host, tree));
    try {
      await frames(4);
      atRest(node);
      expect(slot(host)).toBe(node);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe('typed before hydration');
      expect(renderToString(panel(false))).toBe('');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('does not need a provider, a CSS animation event, or even a frame to show/hide', async () => {
    const view = await mount(panel(false));
    await view.render(panel(true, { initial: true }));
    atRest(slot(view.host));
    await view.render(panel(false));
    expect(view.host.childElementCount).toBe(0);
  });

  it('uses a static end state while lazy features are pending; arrival does not replay it', async () => {
    let resolve!: (features: typeof domAnimation) => void;
    const pending = new Promise<typeof domAnimation>(done => { resolve = done; });
    const tree = (present: boolean) => <LazyMotion features={() => pending} strict>
      {panel(present, { initial: true })}
    </LazyMotion>;
    const view = await mount(tree(true));
    atRest(slot(view.host));
    await view.render(tree(false));
    expect(view.host.childElementCount).toBe(0);
    await view.render(tree(true));
    const node = slot(view.host);
    await focus(node.querySelector('input')!);
    await act(async () => { resolve(domAnimation); });
    await frames(3);
    atRest(node);
    expect(document.activeElement).toBe(node.querySelector('input'));
    await view.render(tree(false));
    await frames(3);
    expect(opacity(node)).toBeLessThan(1);
    await frames(90);
    expect(node.isConnected).toBe(false);
  });
});

// Remaining displacement of the Arc damped spring, initially one unit from rest.
function remaining(token: SpringPresetName, ms: number) {
  const { stiffness, damping, mass } = springPresets[token];
  const a = damping / (2 * mass);
  const d = Math.sqrt(stiffness / mass - a * a);
  const t = ms / 1000;
  return Math.exp(-a * t) * (Math.cos(d * t) + a / d * Math.sin(d * t));
}

describe('Arc presence trajectories', () => {
  const cases: [PresencePreset, SpringPresetName, 'translateX' | 'translateY', number, number][] = [
    ['sidebarPeek', 'snappy', 'translateX', -16, -8], ['sheet', 'layout', 'translateX', 24, 12],
    ['command', 'bouncy', 'translateY', 6, 0], ['menu', 'snappy', 'translateY', -4, -2],
    ['tooltip', 'snappy', 'translateY', -2, -1], ['scene', 'gentle', 'translateY', 6, 0],
    ['message', 'gentle', 'translateY', 4, 0], ['thought', 'snappy', 'translateY', -4, -1],
    ['toast', 'snappy', 'translateY', 8, 2],
  ];

  it.each(cases)('%s enters on its designated axis and exits by the shorter path', async (preset, token, axis, entry, exit) => {
    const view = await mount(ready(false, { preset }));
    const start = performance.now();
    await view.render(ready(true, { preset }));
    const node = slot(view.host);
    await frames();
    const early = coord(node, axis) / entry;
    expect(early).toBeGreaterThan(0.6);
    expect(early).toBeLessThanOrEqual(1);
    if (preset === 'command') {
      expect(coord(node, 'scale')).toBeLessThan(0.985);
      expect(parseFloat(node.style.filter.slice(5))).toBeGreaterThan(0);
    }
    await frames(3);
    expect(coord(node, axis) / entry).toBeLessThan(early);
    expect(coord(node, axis) / entry).toBeCloseTo(remaining(token, performance.now() - start), 3);
    expect(opacity(node)).toBeGreaterThan(0);
    expect(opacity(node)).toBeLessThan(1);
    await frames(90);
    atRest(node);
    await view.render(ready(false, { preset }));
    await frames(3);
    const out = coord(node, axis);
    if (exit) {
      expect(out / exit).toBeGreaterThan(0);
      expect(out / exit).toBeLessThan(1);
    } else {
      expect(out).toBe(0);
    }
    expect(opacity(node)).toBeLessThan(1);
    await frames(90);
    expect(view.host.childElementCount).toBe(0);
  });

  it('keeps the initial paint still by default and mirrors inline-start in RTL', async () => {
    const tree = (present: boolean) => <section dir="rtl">{ready(present, { preset: 'sidebarPeek' })}</section>;
    const view = await mount(tree(true));
    const node = slot(view.host);
    await frames(3);
    atRest(node);
    await view.render(tree(false));
    await frames(3);
    expect(coord(node, 'translateX')).toBeGreaterThan(0);
    await frames(90);
    await view.render(tree(true));
    await frames();
    expect(coord(slot(view.host), 'translateX')).toBeGreaterThan(8);
  });

  it.each([
    ['ltr', 'start', -1], ['ltr', 'end', 1], ['rtl', 'start', 1], ['rtl', 'end', -1],
  ] as const)('follows the actual SheetContent side in %s/%s', async (dir, side, sign) => {
    const tree = (shown: boolean) => <section dir={dir} data-side={side}>{ready(shown, { preset: 'sheet' })}</section>;
    const view = await mount(tree(false));
    await view.render(tree(true));
    await frames(2);
    const node = slot(view.host);
    expect(coord(node, 'translateX') * sign).toBeGreaterThan(0);
    expect(coord(node, 'translateY')).toBe(0);
  });

  it('does not restart an entering or settled message when a new token arrives', async () => {
    const stream = (text: string) => <LazyMotion features={domAnimation} strict>
      <SpringPresence present preset="message" initial presenceKey="same-message">{text}</SpringPresence>
    </LazyMotion>;
    const start = performance.now();
    const view = await mount(stream('a'));
    const node = slot(view.host);
    await frames(2);
    const before = coord(node, 'translateY');
    await view.render(stream('ab'));
    expect(slot(view.host)).toBe(node);
    expect(node.textContent).toBe('ab');
    expect(coord(node, 'translateY')).toBe(before);
    await frames(2);
    expect(coord(node, 'translateY') / 4).toBeCloseTo(remaining('gentle', performance.now() - start), 3);
    await frames(90);
    await view.render(stream('abc'));
    await frames(2);
    atRest(node);
  });

  it('retargets the same actor with outward momentum, not a replay or a zero-velocity restart', async () => {
    const ref = createRef<HTMLDivElement>();
    const tree = (present: boolean) => <StrictMode>{ready(present, { preset: 'sidebarPeek', ref })}</StrictMode>;
    const view = await mount(tree(true));
    const node = ref.current!;
    const input = node.querySelector('input')!;
    input.value = 'keep draft';
    await focus(input);
    await view.render(tree(false));
    expect(node.hasAttribute('inert')).toBe(true);
    expect(node.getAttribute('aria-hidden')).toBe('true');
    expect(node.style.pointerEvents).toBe('none');
    expect(document.activeElement).not.toBe(input);
    await frames(2);
    const caught = coord(node, 'translateX');
    expect(caught).toBeLessThan(0);
    expect(caught).toBeGreaterThan(-6);
    await view.render(tree(true));
    expect(ref.current).toBe(node);
    expect(node.hasAttribute('inert')).toBe(false);
    expect(node.style.pointerEvents).not.toBe('none');
    expect(node.querySelector('input')).toBe(input);
    expect(input.value).toBe('keep draft');
    expect(coord(node, 'translateX')).toBe(caught);
    // One step still travels OUT after retargeting IN. Resetting the velocity
    // would start moving inward immediately; resetting position would jump.
    await frames();
    expect(coord(node, 'translateX')).toBeLessThan(caught);
    await frames(6);
    expect(coord(node, 'translateX')).toBeGreaterThan(caught);
    await frames(90);
    expect(slot(view.host)).toBe(node);
    atRest(node);
  });

  it('reclaims keyed scenes while discarding stale exits without queuing navigation', async () => {
    const tree = (key: string) => ready(true, { presenceKey: key, id: key });
    const view = await mount(tree('a'));
    const a = slot(view.host);
    const input = a.querySelector('input')!;
    input.value = 'in progress';
    await view.render(tree('b'));
    const b = view.host.querySelector<HTMLElement>('#b')!;
    expect(a.hasAttribute('inert')).toBe(true);
    expect(b.hasAttribute('inert')).toBe(false);
    await frames(2);
    await view.render(tree('a'));
    expect(view.host.querySelector('#a')).toBe(a);
    expect(b.hasAttribute('inert')).toBe(true);
    await focus(input);
    await frames(90);
    expect(view.host.childElementCount).toBe(1);
    expect(input.value).toBe('in progress');
    expect(document.activeElement).toBe(input);
  });

  it('cancels the running spring on unmount (including before its next frame)', async () => {
    const view = await mount(ready(true, { preset: 'sidebarPeek' }));
    const node = slot(view.host);
    const x = visualElementStore.get(node)!.getValue('x')!;
    await view.render(ready(false, { preset: 'sidebarPeek' }));
    await frames(2);
    expect(x.isAnimating()).toBe(true);
    await view.render(ready(true, { preset: 'sidebarPeek' }));
    await view.unmount();
    const stopped = x.get();
    expect(x.isAnimating()).toBe(false);
    await frames(90);
    expect(x.get()).toBe(stopped);
    expect(x.isAnimating()).toBe(false);
  });

  it('releases offscreen tracks and does not leave an observer on a settled actor', async () => {
    const original = Object.getOwnPropertyDescriptor(window, 'IntersectionObserver');
    const observe = vi.fn();
    const disconnect = vi.fn();
    let leave!: () => void;
    Object.defineProperty(window, 'IntersectionObserver', { configurable: true, value: class {
      observe = observe;
      disconnect = disconnect;
      constructor(notify: (entries: { isIntersecting: boolean }[]) => void) {
        leave = () => notify([{ isIntersecting: false }]);
      }
    } });
    try {
      const view = await mount(ready(true, { preset: 'command', initial: true }));
      const node = slot(view.host);
      expect(observe).toHaveBeenCalledWith(node);
      await frames(2);
      const scale = visualElementStore.get(node)!.getValue('scale')!;
      expect(scale.isAnimating()).toBe(true);
      await act(async () => leave());
      expect(disconnect).toHaveBeenCalled();
      expect(scale.isAnimating()).toBe(false);
      atRest(node);
      await view.render(ready(false, { preset: 'command' }));
      await act(async () => leave());
      expect(node.isConnected).toBe(false);
    } finally {
      if (original) Object.defineProperty(window, 'IntersectionObserver', original);
      else Reflect.deleteProperty(window, 'IntersectionObserver');
    }
  });

  it.each(['system', 'app', 'hidden'])('settles live %s policy changes and never replays on resume', async source => {
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.spyOn(window, 'matchMedia').mockReturnValue(media as MediaQueryList);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const policy = (reduce: boolean) => act(async () => {
      if (source === 'app') {
        if (reduce) document.documentElement.setAttribute(attribute, 'reduce');
        else document.documentElement.removeAttribute(attribute);
      } else if (source === 'system') {
        media.matches = reduce;
        media.dispatchEvent(new Event('change'));
      } else {
        hidden.mockReturnValue(reduce);
        document.dispatchEvent(new Event('visibilitychange'));
      }
    });
    const view = await mount(ready(true, { preset: 'command', initial: true }));
    const node = slot(view.host);
    await frames(2);
    expect(coord(node, 'scale')).toBeLessThan(1);
    await policy(true);
    atRest(node); // A hidden tab might not get another animation frame.
    await policy(false);
    await frames(4);
    atRest(node);
    await view.render(ready(false, { preset: 'command' }));
    await frames(2);
    expect(opacity(node)).toBeLessThan(1);
    await policy(true);
    expect(view.host.childElementCount).toBe(0);
    await view.render(ready(true, { preset: 'command', initial: true }));
    atRest(slot(view.host));
    await policy(false);
    await frames(4);
    atRest(slot(view.host));
  });
});
