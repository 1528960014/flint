/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReasoningEffortSlider } from './ReasoningEffortSlider';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const options = ['Auto', 'Off', 'Low', 'Medium', 'High', 'XHigh', 'Max'].map(label => ({
  value: label === 'Auto' ? 'auto' : `preset:${label.toLowerCase()}`, label,
}));

describe('ReasoningEffortSlider', () => {
  let host: HTMLDivElement;
  let root: Root;
  const onSelect = vi.fn();
  const rail = () => host.querySelector<HTMLElement>('[role="slider"]')!;
  const value = () => rail().getAttribute('aria-valuetext');
  const render = (stops = options, disabled = false, saved = 'auto') => {
    act(() => root.render(
      <ReasoningEffortSlider options={stops} value={saved} valueLabel="Auto" title="Reasoning effort"
        disabled={disabled} onSelect={onSelect} />,
    ));
  };
  const pointer = (type: string, x: number, id = 1, pointerType = 'mouse') => {
    const event = new MouseEvent(type, { clientX: x, bubbles: true, cancelable: true, button: 0 });
    Object.defineProperties(event, {
      pointerId: { value: id }, pointerType: { value: pointerType }, isPrimary: { value: id === 1 },
    });
    act(() => { rail().dispatchEvent(event); vi.advanceTimersToNextFrame(); });
  };
  const key = (key: string) => act(() => {
    rail().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
  beforeEach(() => {
    vi.useFakeTimers();
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    onSelect.mockReset();
    render();
    vi.spyOn(rail(), 'getBoundingClientRect').mockReturnValue({
      left: 10, right: 290, width: 280,
    } as DOMRect);
    let captured: number | undefined;
    rail().setPointerCapture = vi.fn(id => { captured = id; });
    rail().hasPointerCapture = id => captured === id;
    rail().releasePointerCapture = vi.fn(() => { captured = undefined; });
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(['mouse', 'touch'])('snaps %s preview and commits only on release, including outside the rail', kind => {
    pointer('pointerdown', 32, 1, kind);
    expect(rail().setPointerCapture).toHaveBeenCalledWith(1);
    pointer('pointermove', 147, 1, kind);
    expect(value()).toBe('Medium');
    expect(rail().parentElement?.hasAttribute('data-sweep')).toBe(false);
    expect(host.querySelector('.openbitfun-effort-slider__value')?.textContent).toBe('Medium');
    pointer('pointerup', 290, 2, kind);
    expect(onSelect).not.toHaveBeenCalled();
    pointer('pointermove', 260, 1, kind);
    expect(value()).toBe('Max');
    pointer('pointerup', 400, 1, kind);
    pointer('pointerup', 400, 1, kind);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('preset:max');
    expect(rail().releasePointerCapture).toHaveBeenCalledWith(1);
    expect(rail().parentElement?.dataset.sweep).toBe('a');
    expect(rail().getBoundingClientRect).toHaveBeenCalledTimes(1);
  });

  it.each(['pointercancel', 'lostpointercapture', 'Escape'])('discards the draft on %s', reason => {
    pointer('pointerdown', 190);
    expect(value()).toBe('High');
    if (reason === 'Escape') key(reason);
    else pointer(reason, 190);
    pointer('pointerup', 190);
    expect(value()).toBe('Auto');
    expect(rail().parentElement?.hasAttribute('data-sweep')).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('invalidates an in-flight drag when locked, the catalog changes, or a new saved value arrives', () => {
    pointer('pointerdown', 280);
    render(options, true);
    pointer('pointerup', 280);
    expect(rail().getAttribute('aria-disabled')).toBe('true');
    render();
    pointer('pointerdown', 280);
    render(options.slice(0, 2));
    pointer('pointerup', 280);
    pointer('pointerdown', 280);
    render(options.slice(0, 2), false, 'preset:off');
    pointer('pointerup', 10);
    expect(onSelect).not.toHaveBeenCalled();
    expect(value()).toBe('Off');
  });

  it('supports a two-stop track, labels, bounds and a single tab stop', () => {
    render(options.slice(0, 2));
    expect(rail().getAttribute('aria-valuemin')).toBe('0');
    expect(rail().getAttribute('aria-valuemax')).toBe('1');
    expect(rail().getAttribute('aria-valuenow')).toBe('0');
    expect(rail().getAttribute('aria-orientation')).toBe('horizontal');
    expect(document.getElementById(rail().getAttribute('aria-labelledby')!)?.textContent).toBe('Reasoning effort');
    expect(Array.from(host.querySelectorAll('button')).every(el => el.tabIndex === -1)).toBe(true);
    key('Home');
    key('ArrowLeft');
    expect(onSelect).not.toHaveBeenCalled();
    key('End');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('preset:off');
    onSelect.mockClear();
    pointer('pointerdown', 250);
    pointer('pointerup', 250);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('preset:off');
    render(options.slice(0, 2), false, 'preset:off');
    act(() => host.querySelector<HTMLButtonElement>('button[data-openbitfun-value="auto"]')!.click());
    expect(onSelect).toHaveBeenLastCalledWith('auto');
    expect(document.activeElement).toBe(rail());
  });

  it('mirrors both pointer hit testing and horizontal arrows in RTL', () => {
    rail().style.direction = 'rtl';
    pointer('pointerdown', 11);
    expect(value()).toBe('Max');
    pointer('pointerup', 11);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('preset:max');
    key('ArrowLeft');
    expect(onSelect).toHaveBeenLastCalledWith('preset:off');
  });
});
