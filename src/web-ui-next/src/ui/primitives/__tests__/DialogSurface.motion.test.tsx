import { StrictMode, act, createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { surfaceRender } from '../DialogSurface.motion';
import { mount } from './harness';

const attr = 'data-flint-reduced-motion';
const orig = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate');
function flights() {
  const tracks: { currentTime: number; cancel: ReturnType<typeof vi.fn>; frames: Keyframe[]; duration: number }[] = [];
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true,
    value: (frames: Keyframe[], { duration }: { duration: number }) => {
      const track = { currentTime: 0, cancel: vi.fn(), frames, duration };
      tracks.push(track);
      return track;
    } });
  return tracks;
}
afterEach(async () => {
  if (orig) Object.defineProperty(HTMLElement.prototype, 'animate', orig);
  else Reflect.deleteProperty(HTMLElement.prototype, 'animate');
  await act(async () => { document.documentElement.removeAttribute(attr); });
  vi.restoreAllMocks();
});

describe('finite Base surface effects', () => {
  it('keeps the Base host and delegated ref on enter → exit → reopen in Strict Effects', async () => {
    const tracks = flights(), ref = createRef<HTMLDivElement>();
    const face = surfaceRender('command', <div ref={ref} />);
    const tree = (open: boolean) => <StrictMode>{face({ children: <input /> }, { open })}</StrictMode>;
    const view = await mount(tree(true));
    const first = tracks.at(-1)!;
    expect(first.cancel).not.toHaveBeenCalled();
    expect(first.frames[0]).toMatchObject({ opacity: 0, transform: 'translate(0px, 6px) scale(0.97)', filter: 'blur(3px)' });
    const host = ref.current, input = host!.querySelector('input')!;
    input.value = 'draft';
    first.currentTime = first.duration / 4;
    await view.render(tree(false));
    const leave = tracks.at(-1)!;
    expect(first.cancel).toHaveBeenCalledOnce();
    expect(host!.hasAttribute('inert')).toBe(true);
    expect(leave.frames[0]!.opacity).toBeGreaterThan(0);
    expect(leave.frames.at(-1)).toMatchObject({ opacity: 0, transform: 'translate(0px, 0px) scale(0.99)', filter: 'blur(0px)' });
    leave.currentTime = leave.duration / 2;
    await view.render(tree(true));
    expect(ref.current).toBe(host);
    expect(ref.current!.hasAttribute('inert')).toBe(false);
    expect(host!.querySelector('input')).toBe(input);
    expect(input.value).toBe('draft');
    expect(leave.cancel).toHaveBeenCalledOnce();
    expect(tracks.at(-1)!.frames[0]).not.toEqual(first.frames[0]);
    await view.unmount();
    expect(tracks.at(-1)!.cancel).toHaveBeenCalledOnce();
  });

  it.each(['app', 'system'])('drops active and future displacement under live %s reduce without replay', async mode => {
    const tracks = flights();
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.spyOn(window, 'matchMedia').mockReturnValue(media as MediaQueryList);
    const set = (value: boolean) => act(async () => {
      if (mode === 'app') document.documentElement.setAttribute(attr, value ? 'reduce' : 'system');
      else { media.matches = value; media.dispatchEvent(new Event('change')); }
    });
    const face = surfaceRender('sheet');
    const tree = (open: boolean) => face({ style: { direction: 'rtl' } }, { open, side: 'start' });
    const view = await mount(tree(true));
    expect(tracks[0]!.frames[0]!.transform).toBe('translate(24px, 0px) scale(1)');
    await set(true);
    expect(tracks[0]!.cancel).toHaveBeenCalledOnce();
    await view.render(tree(false));
    expect(view.host.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
    await view.render(tree(true)); await set(false);
    expect(tracks).toHaveLength(1);
    await view.render(tree(false));
    expect(tracks.at(-1)!.frames.at(-1)!.transform).toBe('translate(12px, 0px) scale(1)');
  });

  it.each([
    ['menu', 'top', 'translate(0px, 4px) scale(0.98)', 'translate(0px, 2px) scale(0.99)'],
    ['tooltip', 'left', 'translate(2px, 0px) scale(1)', 'translate(1px, 0px) scale(1)'],
  ] as const)('uses the final collision side and origin for %s', async (kind, side, start, end) => {
    const tracks = flights(), face = surfaceRender(kind);
    const render = (open: boolean) => face({}, { open, side });
    const view = await mount(render(true));
    expect(tracks[0]!.frames[0]!.transform).toBe(start);
    expect((view.host.firstElementChild as HTMLElement).style.transformOrigin).toContain('--transform-origin');
    tracks[0]!.currentTime = tracks[0]!.duration;
    await view.render(render(false));
    expect(tracks.at(-1)!.frames.at(-1)!.transform).toBe(end);
  });
});
