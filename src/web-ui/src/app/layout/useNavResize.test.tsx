// @vitest-environment jsdom
import React, { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { useNavResize } from './useNavResize';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('navigation resize interaction', () => {
  let root: Root;
  let container: HTMLDivElement;
  let committed: Mock<(width: number) => void>;
  let collapse: Mock<() => void>;
  let resizing: Mock<(active: boolean) => void>;

  function Harness({ collapsed }: { collapsed: boolean }) {
    const [width, setWidth] = useState(300);
    const workspaceRef = useRef<HTMLDivElement>(null);
    const handlers = useNavResize({
      workspaceRef, width, minWidth: 216, maxWidth: 480, minSceneWidth: 560,
      collapseThreshold: 64, collapsed,
      onWidthChange: next => { committed(next); setWidth(next); },
      onCollapse: collapse, onResizeStateChange: resizing,
    });
    return <div ref={workspaceRef} style={{ '--nav-width': `${width}px` } as React.CSSProperties}>
      {!collapsed && <div role="separator" tabIndex={0} {...handlers} />}
    </div>;
  }

  const workspace = () => container.firstElementChild as HTMLElement;
  const divider = () => container.querySelector<HTMLElement>('[role="separator"]')!;
  const width = () => workspace().style.getPropertyValue('--nav-width');
  const render = (collapsed = false) => act(() => root.render(<Harness collapsed={collapsed} />));
  const pointer = (type: string, x: number, pointerId = 1, button = 0) => act(() => {
    const event = new MouseEvent(type, { clientX: x, button, bubbles: true, cancelable: true });
    Object.defineProperty(event, 'pointerId', { value: pointerId });
    (type === 'pointerdown' ? divider() : window).dispatchEvent(event);
  });
  const key = (value: string, shiftKey = false) => act(() => divider().dispatchEvent(
    new KeyboardEvent('keydown', { key: value, shiftKey, bubbles: true, cancelable: true }),
  ));
  const frame = () => act(() => vi.advanceTimersByTime(16));

  beforeEach(() => {
    committed = vi.fn(); collapse = vi.fn(); resizing = vi.fn();
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    container = document.createElement('div'); document.body.append(container);
    root = createRoot(container); render();
    Object.defineProperty(workspace(), 'clientWidth', { value: 1100, configurable: true });
  });

  afterEach(() => {
    act(() => root.unmount()); container.remove();
    vi.unstubAllGlobals(); vi.useRealTimers();
  });

  it('paints the latest pointer position, then commits the release position without recoil', () => {
    pointer('pointerdown', 300);
    pointer('pointermove', 370); pointer('pointermove', 245);
    expect(workspace().dataset.resizing).toBe('true');
    expect(width()).toBe('300px');
    frame();
    expect(width()).toBe('245px');
    expect(committed).not.toHaveBeenCalled();
    pointer('pointermove', 380); pointer('pointerup', 382); frame();
    expect(committed).toHaveBeenCalledExactlyOnceWith(382);
    expect(width()).toBe('382px');
    expect(workspace().hasAttribute('data-resizing')).toBe(false);
    expect(resizing.mock.calls).toEqual([[true], [false]]);
  });

  it('reserves the center width, clamps the sidebar at its minimum, and collapses only on release', () => {
    Object.defineProperty(workspace(), 'clientWidth', { value: 900 });
    pointer('pointerdown', 300); pointer('pointermove', 600); frame();
    expect(width()).toBe('340px');
    pointer('pointermove', 125); frame();
    expect(width()).toBe('216px');
    expect(collapse).not.toHaveBeenCalled();
    pointer('pointerup', 125);
    expect(committed).toHaveBeenCalledExactlyOnceWith(216);
    expect(collapse).toHaveBeenCalledOnce();
  });

  it('commits the last tracked position on system cancellation', () => {
    pointer('pointerdown', 300); pointer('pointermove', 340);
    pointer('pointercancel', 0); frame();
    expect(committed).toHaveBeenCalledExactlyOnceWith(340);
    expect(width()).toBe('340px');
    expect(workspace().hasAttribute('data-resizing')).toBe(false);
  });

  it.each(['Escape', 'blur', 'collapse', 'unmount'])('discards uncommitted movement on %s', reason => {
    pointer('pointerdown', 300); pointer('pointermove', 340); frame();
    if (reason === 'Escape') key(reason);
    else if (reason === 'blur') act(() => window.dispatchEvent(new Event(reason)));
    else if (reason === 'collapse') render(true);
    else act(() => root.render(null));
    pointer('pointerup', 420);
    expect(committed).not.toHaveBeenCalled();
    expect(document.body.hasAttribute('data-pane-resizing')).toBe(false);
    if (reason !== 'unmount') expect(width()).toBe('300px');
  });

  it('lets only the pointer holding the divider change or commit its width', () => {
    pointer('pointerdown', 300, 1, 2);
    expect(workspace().hasAttribute('data-resizing')).toBe(false);
    pointer('pointerdown', 300);
    pointer('pointerdown', 200, 2); pointer('pointermove', 100, 2);
    pointer('pointercancel', 100, 2); pointer('pointerup', 100, 2); frame();
    expect(width()).toBe('300px');
    expect(committed).not.toHaveBeenCalled();
    pointer('pointerup', 340);
    expect(committed).toHaveBeenCalledExactlyOnceWith(340);
  });

  it('supports keyboard resizing with the same center-width constraint', () => {
    Object.defineProperty(workspace(), 'clientWidth', { value: 940 });
    key('ArrowLeft'); key('ArrowRight', true); key('Home'); key('End');
    expect(committed.mock.calls).toEqual([[290], [330], [216], [380]]);
    expect(width()).toBe('380px');
  });
});
