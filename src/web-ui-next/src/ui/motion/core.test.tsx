import { LazyMotion, MotionConfigContext } from 'motion/react';
import { act } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '../primitives/__tests__/harness';
import { MotionProvider, useMotionReduced } from './MotionProvider';
import { springPresets } from './presets';

// Observe the public LazyMotion boundary without replacing its implementation.
vi.mock('motion/react', async importOriginal => {
  const motion = await importOriginal<typeof import('motion/react')>();
  return { ...motion, LazyMotion: vi.fn(motion.LazyMotion) };
});

const attribute = 'data-flint-reduced-motion';

function Probe() {
  return <output>{useMotionReduced() ? 'static' : 'animate'}</output>;
}

function ConfigProbe() {
  return <MotionConfigContext.Consumer>{({ reducedMotion, skipAnimations }) =>
    <output>{skipAnimations ? 'skip' : 'play'}:{reducedMotion}</output>}
  </MotionConfigContext.Consumer>;
}

function mockSystem(matches: boolean) {
  const media = Object.assign(new EventTarget(), { matches });
  vi.spyOn(window, 'matchMedia').mockReturnValue(media as MediaQueryList);
  return { media, change: (next: boolean) => act(async () => {
    media.matches = next;
    media.dispatchEvent(new Event('change'));
  }) };
}

afterEach(async () => {
  await act(async () => { document.documentElement.removeAttribute(attribute); });
  vi.restoreAllMocks();
});

describe('motion core', () => {
  it('exposes the four named spring transitions', () => {
    expect(springPresets).toEqual({
      snappy: { type: 'spring', stiffness: 700, damping: 40, mass: 0.8 },
      bouncy: { type: 'spring', stiffness: 440, damping: 29, mass: 1 },
      gentle: { type: 'spring', stiffness: 220, damping: 26, mass: 1 },
      layout: { type: 'spring', stiffness: 500, damping: 38, mass: 1 },
    });
  });

  it.each([undefined, 'max'] as const)('renders static on the server and defers the %s bundle', async features => {
    const media = vi.spyOn(window, 'matchMedia');
    const observe = vi.spyOn(MutationObserver.prototype, 'observe');
    expect(renderToString(<MotionProvider features={features}><Probe /></MotionProvider>))
      .toBe('<output>static</output>');
    expect(media).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
    const loader = vi.mocked(LazyMotion).mock.lastCall?.[0].features;
    if (typeof loader !== 'function') throw new Error('Expected an asynchronous feature loader');
    const bundle = await loader();
    expect(bundle).toHaveProperty('animation');
    expect('layout' in bundle).toBe(features === 'max');
    expect('drag' in bundle).toBe(features === 'max');
  });

  it('combines live system and root preferences even without a provider', async () => {
    const system = mockSystem(true);
    const root = document.documentElement;
    const view = await mount(<Probe />);
    expect(view.host.textContent).toBe('static');
    await act(async () => { root.setAttribute(attribute, 'reduce'); });
    await system.change(false);
    expect(view.host.textContent).toBe('static');
    await act(async () => { root.removeAttribute(attribute); });
    expect(view.host.textContent).toBe('animate');
    await system.change(true);
    expect(view.host.textContent).toBe('static');
    await system.change(false);
    await act(async () => { root.setAttribute(attribute, 'reduce'); });
    expect(view.host.textContent).toBe('static');
  });

  it('sets the whole subtree to static in the background and restores it without remounting', async () => {
    mockSystem(false);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const view = await mount(<MotionProvider><ConfigProbe /></MotionProvider>);
    await act(async () => { await vi.dynamicImportSettled(); });
    const output = view.host.firstElementChild;
    expect(output?.textContent).toBe('play:never');
    hidden.mockReturnValue(true);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(output?.textContent).toBe('skip:always');
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(view.host.firstElementChild).toBe(output);
    expect(output?.textContent).toBe('play:never');
  });

  it('shares one subscription and releases every observer/listener on last unmount', async () => {
    const { media, change } = mockSystem(false);
    const listen = vi.spyOn(media, 'addEventListener');
    const unlisten = vi.spyOn(media, 'removeEventListener');
    const visibility = vi.spyOn(document, 'addEventListener');
    const unwatch = vi.spyOn(document, 'removeEventListener');
    const observe = vi.spyOn(MutationObserver.prototype, 'observe');
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
    const first = await mount(<Probe />);
    const second = await mount(<Probe />);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledWith(document.documentElement, { attributes: true, attributeFilter: [attribute] });
    expect(listen).toHaveBeenCalledTimes(1);
    const mediaListener = listen.mock.calls[0]?.[1];
    const visibilityCalls = visibility.mock.calls.filter(([type]) => type === 'visibilitychange');
    expect(visibilityCalls).toHaveLength(1);
    await first.unmount();
    expect(disconnect).not.toHaveBeenCalled();
    await change(true);
    expect(second.host.textContent).toBe('static');
    await second.unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(unlisten).toHaveBeenCalledWith('change', mediaListener);
    expect(unwatch.mock.calls).toContainEqual(visibilityCalls[0]);
  });
});
