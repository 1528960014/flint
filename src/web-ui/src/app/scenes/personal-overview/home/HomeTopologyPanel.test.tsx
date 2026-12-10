// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomeTopologyPanel } from './HomeTopologyPanel';
import type { HomeTelemetrySnapshot } from './homeTelemetryTypes';

vi.mock('@/infrastructure/config/services/CharacterPackService', () => ({
  useCharacterPacks: () => ({ assistantPackId: 'tufts' }),
}));

vi.mock('@/shared/character-engine', async importOriginal => ({
  ...await importOriginal<typeof import('@/shared/character-engine')>(),
  SceneGraphCharacter: ({ animate }: { animate: boolean }) => <span data-actor-animated={animate} />,
}));

const snapshot = {
  loading: false,
  agents: [{
    id: 'a', workspaceId: 'a', name: 'Agent', stableKey: 'a', accent: 'currentColor',
    motif: 'coder', status: 'online', engineLabel: 'Engine', tokens: 10, sessions: 1,
  }],
  channels: [{
    id: 'c', key: 'c', name: 'Channel', protocol: 'Model', series: 1, priced: false,
    tokens: 10, focusTokens: 10, requests: 1, costUSD: 0, cacheRate: null, subModels: [],
  }],
  edges: [{
    key: 'a:c', agentId: 'a', agentName: 'Agent', channelId: 'c', channelName: 'Channel',
    series: 1, tokens: 10, shareOfAgent: 1, shareOfChannel: 1, primaryModel: 'Model', costUSD: 0, priced: false,
  }],
} as HomeTelemetrySnapshot;
const noEdges = { ...snapshot, edges: [] };

describe('home topology particle playback', () => {
  let container: HTMLDivElement;
  let root: Root;
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  let time = 0;
  const gradient = () => ({ addColorStop: vi.fn() });
  const ctx = {
    save: vi.fn(), restore: vi.fn(), setTransform: vi.fn(), clearRect: vi.fn(),
    createLinearGradient: gradient, createRadialGradient: gradient,
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), arc: vi.fn(), stroke: vi.fn(), fill: vi.fn(),
  };
  function frame() {
    act(() => {
      time += 40;
      for (const id of [...frames.keys()]) {
        const callback = frames.get(id);
        frames.delete(id);
        callback?.(time);
      }
    });
  }
  function render(data = snapshot, active = true) {
    act(() => root.render(
      <HomeTopologyPanel snapshot={data} selection={null} isActive={active} themeMode="dark"
        onSelectNode={vi.fn()} onClearSelection={vi.fn()} onTooltipChange={vi.fn()} />,
    ));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('IntersectionObserver', undefined);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.tagName === 'BUTTON') {
        return new DOMRect(this.classList.contains('flint-home__topo-node--channel') ? 400 : 0, 20, 80, 40);
      }
      return new DOMRect(0, 0, 480, 160);
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    frames.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('clears once per empty interval and wakes when drawable edges arrive, even without IntersectionObserver', () => {
    render(noEdges);
    expect(frames.size).toBe(0);
    frame();
    frame();
    expect(ctx.clearRect).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(0);
    expect(container.querySelector('[data-actor-animated="false"]')).not.toBeNull();

    render();
    frame();
    frame();
    expect(container.querySelector('[data-actor-animated="true"]')).not.toBeNull();
    expect(ctx.stroke).toHaveBeenCalled();
    expect(ctx.fill).toHaveBeenCalled();
    expect(frames.size).toBe(1);

    ctx.clearRect.mockClear();
    render(noEdges);
    frame();
    render({ ...noEdges, edges: [] });
    expect(frames.size).toBe(0);
    frame();
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(ctx.clearRect).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(0);
  });

  it('cancels frames offscreen and resumes a single drawing loop on re-entry', () => {
    const observe = vi.fn();
    const disconnect = vi.fn();
    let intersect!: (visible: boolean) => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {
        intersect = visible => act(() => callback([{ target: observe.mock.lastCall?.[0], isIntersecting: visible }]));
      }
      observe = observe;
      disconnect = disconnect;
    });
    render();
    expect(observe).toHaveBeenCalledOnce();
    expect(container.contains(observe.mock.calls[0][0])).toBe(true);
    intersect(true);
    frame();
    frame();
    expect(ctx.fill).toHaveBeenCalled();

    intersect(false);
    ctx.fill.mockClear();
    act(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(frames.size).toBe(0);
    frame();
    expect(ctx.fill).not.toHaveBeenCalled();

    intersect(true);
    intersect(true);
    frame();
    frame();
    expect(ctx.fill).toHaveBeenCalled();
    expect(frames.size).toBe(1);
    act(() => root.render(null));
    expect(frames.size).toBe(0);
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('leaves the SVG conduits in place without particle frames under reduced motion', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    render();
    frame();
    frame();
    expect(container.querySelector('.flint-home__flow-tube')).not.toBeNull();
    expect(ctx.fill).not.toHaveBeenCalled();
    expect(frames.size).toBe(0);
  });
});
