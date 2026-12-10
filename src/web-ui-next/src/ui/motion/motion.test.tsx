import { act, createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnimatedCollapsible, BorderBeam, CardHighlight, Collapsible, CollapsibleTrigger, EnterTransition,
  NumberTicker, SlidingPill, SurfaceGlowCard, Tabs, TabsList, TabsTrigger, TextShimmer } from '@/ui';
import { click, mount, slot } from '../primitives/__tests__/harness';

afterEach(() => {
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('data-flint-reduced-motion');
});

function clock() {
  let now = 0, serial = 0;
  const requests = new Map<number, FrameRequestCallback>();
  vi.spyOn(window.performance, 'now').mockImplementation(() => now);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(fn => { requests.set(++serial, fn); return serial; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { requests.delete(id); });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 100, 16));
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.spyOn(window, 'matchMedia').mockReturnValue(media as MediaQueryList);
  return { requests, media, frame(time: number) {
    now = time;
    const pending = [...requests.values()];
    requests.clear();
    for (const fn of pending) fn(time);
  } };
}

describe('finite desktop motion', () => {
  it('never tweens first render; concurrent KPIs share one frame and leave no idle callback', async () => {
    const { requests, frame } = clock();
    const tree = (n: number) => <><NumberTicker value={n} /><NumberTicker value={n + 2} /></>;
    const view = await mount(tree(40));
    expect(requests.size).toBe(0);
    await view.render(tree(80));
    expect(requests.size).toBe(1);
    const visual = slot('number-ticker-value');
    expect(visual.textContent).toBe('40');
    expect(visual.getAttribute('aria-hidden')).toBe('true');
    expect(visual.nextElementSibling?.textContent).toBe('80');
    frame(100);
    expect(Number(visual.textContent)).toBeGreaterThan(40);
    expect(Number(visual.textContent)).toBeLessThan(80);
    expect(requests.size).toBe(1);
    frame(320);
    expect(visual.textContent).toBe('80');
    expect(requests.size).toBe(0);
    frame(10320);
    expect(requests.size).toBe(0);
  });

  it.each(['system', 'app', 'background', 'offscreen', 'unmount'])('retires frames immediately on %s and never replays them', async mode => {
    const { requests, media } = clock();
    const disconnect = vi.fn();
    let outside: (() => void) | undefined;
    const original = window.IntersectionObserver;
    if (mode === 'offscreen') {
      window.IntersectionObserver = class {
        constructor(callback: IntersectionObserverCallback) {
          outside = () => callback([{ target: slot('number-ticker-value'), isIntersecting: false, boundingClientRect: new DOMRect(), intersectionRatio: 0, intersectionRect: new DOMRect(), rootBounds: null, time: 0 }], this as unknown as IntersectionObserver);
        }
        observe() {} unobserve() {} disconnect = disconnect;
      } as unknown as typeof IntersectionObserver;
    }
    try {
      const view = await mount(<NumberTicker value={3} />);
      await view.render(<NumberTicker value={9} />);
      expect(requests.size).toBe(1);
      if (mode === 'system') { media.matches = true; media.dispatchEvent(new Event('change')); }
      if (mode === 'app') await act(async () => { document.documentElement.dataset.flintReducedMotion = 'reduce'; });
      if (mode === 'background') {
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        document.dispatchEvent(new Event('visibilitychange'));
      }
      if (mode === 'offscreen') outside!();
      if (mode === 'unmount') await view.unmount();
      expect(requests.size).toBe(0);
      if (mode !== 'unmount') expect(slot('number-ticker-value').textContent).toBe('9');
      if (mode === 'offscreen') expect(disconnect).toHaveBeenCalledTimes(1);
      media.matches = false;
      media.dispatchEvent(new Event('change'));
      delete document.documentElement.dataset.flintReducedMotion;
      expect(requests.size).toBe(0);
    } finally {
      if (original) window.IntersectionObserver = original;
      else Reflect.deleteProperty(window, 'IntersectionObserver');
    }
  });

  it('skips hidden, reduced, missing and high-frequency values; keeps the final format exact', async () => {
    const { media, requests, frame } = clock();
    // Callers own locale and units.
    const format = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2 });
    const tree = (value: number | null) => <NumberTicker value={value} format={format} />;
    const view = await mount(tree(null));
    expect(slot('number-ticker-value').textContent).toBe('—');
    await view.render(tree(1000));
    expect(requests.size).toBe(0);
    media.matches = true;
    await view.render(tree(2000));
    expect(requests.size).toBe(0);
    expect(slot('number-ticker-value').textContent).toBe(format.format(2000));
    media.matches = false;
    frame(400);
    await view.render(tree(3000));
    frame(420);
    await view.render(tree(4000));
    expect(requests.size).toBe(0);
    expect(slot('number-ticker-value').textContent).toBe(format.format(4000));
    frame(1000);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(-1000, 0, 100, 20));
    await view.render(tree(5000));
    expect(requests.size).toBe(0);
  });

  it('sweeps once per thinking phase, leaves readable text, and has no JS frame clock', async () => {
    const { requests } = clock();
    const tree = (label: string, active: boolean) => <TextShimmer active={active}>{label}</TextShimmer>;
    const view = await mount(tree('Thinking', true));
    const light = slot('text-shimmer-light');
    expect(light.getAttribute('aria-hidden')).toBe('true');
    expect(light.hasAttribute('data-running')).toBe(true);
    light.dispatchEvent(new Event('animationend'));
    await view.render(tree('Still working', true));
    expect(light.hasAttribute('data-running')).toBe(false);
    await view.render(tree('Idle', false));
    expect(slot('text-shimmer').textContent).toBe('Idle');
    document.documentElement.dataset.flintReducedMotion = 'reduce';
    await view.render(tree('Thinking', true));
    expect(slot('text-shimmer-light').hasAttribute('data-running')).toBe(false);
    expect(requests.size).toBe(0);
  });

  it('leaves actual tab/disclosure controls in charge and makes only the pill decorative', async () => {
    const view = await mount(<><BorderBeam><input aria-label="Draft" /></BorderBeam>
      <SurfaceGlowCard><button>Details</button></SurfaceGlowCard>
      <EnterTransition><Collapsible><CollapsibleTrigger>Trace</CollapsibleTrigger>
        <AnimatedCollapsible keepMounted>Result</AnimatedCollapsible></Collapsible></EnterTransition>
      <Tabs defaultValue="a"><TabsList aria-label="Views"><TabsTrigger value="a">A</TabsTrigger>
        <TabsTrigger value="b">B</TabsTrigger><SlidingPill /></TabsList></Tabs></>);
    expect(CardHighlight).toBe(SurfaceGlowCard);
    for (const name of ['border-beam', 'surface-glow-card', 'enter-transition']) expect(slot(name).tabIndex).toBe(-1);
    expect(slot('animated-collapsible').hasAttribute('inert')).toBe(true);
    await click(slot('collapsible-trigger'));
    expect(slot('animated-collapsible').hasAttribute('inert')).toBe(false);
    expect(slot('sliding-pill').getAttribute('aria-hidden')).toBe('true');
    const target = createRef<HTMLButtonElement>();
    await view.render(<nav><button ref={target} aria-current="page">Home</button><SlidingPill targetRef={target} activeKey="home" /></nav>);
    expect(slot('sliding-pill').style.getPropertyValue('--active-tab-left')).toBe('0px');
    expect(target.current?.getAttribute('aria-current')).toBe('page');
  });
});
