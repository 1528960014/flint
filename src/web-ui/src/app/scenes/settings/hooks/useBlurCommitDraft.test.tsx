// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseStrictInteger, useBlurCommitDraft } from './useBlurCommitDraft';

type Options = Parameters<typeof useBlurCommitDraft>[0];
let root: Root;
let container: HTMLDivElement;
let input: HTMLInputElement;
let draft: ReturnType<typeof useBlurCommitDraft>;
const bubbled = vi.fn();

function Probe(options: Options) {
  draft = useBlurCommitDraft(options);
  return <div onKeyDown={bubbled}><input {...draft.inputProps} /></div>;
}

function render(onCommit: Options['onCommit'], value = 'initial', validate?: Options['validate']) {
  act(() => root.render(
    <React.StrictMode><Probe value={value} onCommit={onCommit} validate={validate} /></React.StrictMode>,
  ));
  input = container.querySelector('input')!;
}

function type(text: string) {
  act(() => {
    input.focus();
    // Use the native setter so React sees a browser edit rather than a prop assignment.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function key(name: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: name, ...init });
  act(() => { input.dispatchEvent(event); });
  return event;
}

function composition(phase: 'start' | 'end') {
  act(() => { input.dispatchEvent(new CompositionEvent(`composition${phase}`, { bubbles: true })); });
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

describe('useBlurCommitDraft', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    bubbled.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('marks the input for overlay capture and consumes Escape without a blur write', () => {
    const writer = vi.fn();
    render(writer);
    expect(input.matches('[data-settings-draft]')).toBe(true);
    type('local');
    render(writer, 'refreshed');
    expect(input.value).toBe('local');
    expect(draft.dirty).toBe(true);
    expect(key('Escape').defaultPrevented).toBe(true);
    expect(bubbled).not.toHaveBeenCalled();
    expect(input.value).toBe('refreshed');
    expect(document.activeElement).not.toBe(input);
    expect(draft).toMatchObject({ dirty: false, pending: false, saved: false, error: null });
    expect(writer).not.toHaveBeenCalled();
  });

  it('does not commit an untouched focus snapshot over a background refresh', async () => {
    const writer = vi.fn();
    render(writer);
    act(() => input.focus());
    render(writer, 'new');
    expect(input.value).toBe('initial');
    expect(draft.dirty).toBe(false);
    act(() => input.blur());
    expect(input.value).toBe('new');
    render(writer, 'newer');
    expect(input.value).toBe('newer');
    expect(await draft.commit()).toBe(true);
    expect(writer).not.toHaveBeenCalled();
  });

  it('deduplicates Enter, its native blur and a simultaneous leave guard, then expires saved', async () => {
    vi.useFakeTimers();
    const write = deferred();
    const writer = vi.fn(() => write.promise);
    const validate = vi.fn(() => null);
    render(writer, 'old', validate);
    type('new');
    expect(key('Enter').defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(input);
    const guard = draft.commit();
    expect(draft.commit()).toBe(guard);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(writer).toHaveBeenCalledTimes(1);
    expect(writer).toHaveBeenCalledWith('new');
    expect(draft).toMatchObject({ dirty: true, pending: true, saved: false });
    render(writer, 'background', validate);
    expect(input.value).toBe('new');
    await act(async () => { write.resolve(); expect(await guard).toBe(true); });
    expect(draft).toMatchObject({ dirty: false, pending: false, saved: true, error: null });
    expect(input.value).toBe('new');
    act(() => { vi.advanceTimersByTime(2000); });
    expect(draft.saved).toBe(false);
    type('other');
    key('Escape');
    expect(input.value).toBe('new');
    expect(writer).toHaveBeenCalledTimes(1);
  });

  it('keeps invalid text across blur and refresh, revalidates on retry and clears errors on edit', async () => {
    const writer = vi.fn();
    const validate = vi.fn((text: string) => parseStrictInteger(text, 1, 20) === null ? 'invalid' : null);
    render(writer, '2', validate);
    type('3x');
    key('Enter');
    expect(validate).toHaveBeenCalledTimes(1);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    render(writer, '4', validate);
    expect(input.value).toBe('3x');
    expect(draft).toMatchObject({ error: 'invalid', dirty: true, pending: false });
    act(() => draft.retry());
    expect(validate).toHaveBeenCalledTimes(2);
    expect(writer).not.toHaveBeenCalled();
    type('12');
    expect(draft.error).toBeNull();
    await act(async () => { input.blur(); });
    expect(writer).toHaveBeenCalledWith('12');
    expect(draft).toMatchObject({ dirty: false, saved: true });
  });

  it('retains a rejected draft and retries it with the latest callback, not the refreshed value', async () => {
    const writer = vi.fn().mockRejectedValue(new Error('offline'));
    render(writer);
    type('mine');
    await act(async () => { input.blur(); });
    expect(draft).toMatchObject({ dirty: true, pending: false, error: 'offline', saved: false });
    const replacement = vi.fn();
    render(replacement, 'server');
    expect(input.value).toBe('mine');
    await act(async () => { draft.retry(); draft.retry(); });
    expect(replacement).toHaveBeenCalledTimes(1);
    expect(replacement).toHaveBeenCalledWith('mine');
    expect(draft).toMatchObject({ dirty: false, pending: false, error: null, saved: true });
  });

  it('uses an empty error for an untyped throw, and reset discards both error and retry', async () => {
    const writer = vi.fn(() => { throw { message: 'private detail' }; });
    render(writer);
    type('mine');
    await act(async () => { expect(await draft.commit()).toBe(false); });
    expect(draft.error).toBe('');
    act(() => { draft.reset(); draft.retry(); input.blur(); });
    expect(draft).toMatchObject({ error: null, dirty: false, pending: false });
    expect(input.value).toBe('initial');
    expect(writer).toHaveBeenCalledTimes(1);
  });

  it('preserves string rejections from host commands', async () => {
    const writer = vi.fn().mockRejectedValue('permission denied');
    render(writer);
    type('mine');
    await act(async () => { expect(await draft.commit()).toBe(false); });
    expect(draft.error).toBe('permission denied');
  });

  it.each(['resolve', 'reject'] as const)('a slow %s cannot consume newer typing or signal safe navigation', async outcome => {
    const write = deferred();
    const writer = vi.fn(() => write.promise);
    render(writer);
    type('submitted');
    let save!: Promise<boolean>;
    act(() => { save = draft.commit(); });
    type('still editing');
    await act(async () => {
      if (outcome === 'resolve') write.resolve();
      else write.reject(new Error('stale'));
      expect(await save).toBe(false);
    });
    expect(input.value).toBe('still editing');
    expect(draft).toMatchObject({ dirty: true, pending: false, saved: false, error: null });
    key('Escape');
    expect(input.value).toBe(outcome === 'resolve' ? 'submitted' : 'initial');
    expect(writer).toHaveBeenCalledTimes(1);
  });

  it('ignores late writes after a newer save or explicit reset', async () => {
    const slow = deferred();
    const fast = deferred();
    const cancelled = deferred();
    const writer = vi.fn().mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise)
      .mockReturnValueOnce(cancelled.promise);
    render(writer);
    type('a');
    key('Enter');
    type('b');
    act(() => input.blur());
    await act(async () => { fast.resolve(); });
    await act(async () => { slow.resolve(); });
    expect(input.value).toBe('b');
    expect(draft).toMatchObject({ dirty: false, saved: true, pending: false });
    type('c');
    act(() => { void draft.commit(); });
    key('Escape');
    await act(async () => { cancelled.reject(new Error('late')); });
    expect(input.value).toBe('b');
    expect(draft).toMatchObject({ dirty: false, error: null, saved: false, pending: false });
    expect(writer).toHaveBeenCalledTimes(3);
  });

  it('leaves composition Enter and Escape to the IME, including native flags and keyCode 229', async () => {
    const writer = vi.fn();
    render(writer);
    type('pin');
    expect(key('Enter', { isComposing: true }).defaultPrevented).toBe(false);
    expect(key('Escape', { keyCode: 229 }).defaultPrevented).toBe(false);
    composition('start');
    expect(key('Enter').defaultPrevented).toBe(false);
    expect(key('Escape').defaultPrevented).toBe(false);
    expect(await draft.commit()).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('pin');
    expect(writer).not.toHaveBeenCalled();
    type('拼');
    composition('end');
    await act(async () => { input.blur(); });
    expect(writer).toHaveBeenCalledTimes(1);
    expect(writer).toHaveBeenCalledWith('拼');
  });

  it('waits for compositionend when focus leaves before the IME commits its final text', async () => {
    const writer = vi.fn();
    render(writer);
    act(() => input.focus());
    composition('start');
    type('zhong');
    act(() => input.blur());
    expect(writer).not.toHaveBeenCalled();
    await act(async () => {
      input.value = '中';
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
    });
    expect(writer).toHaveBeenCalledTimes(1);
    expect(writer).toHaveBeenCalledWith('中');
    expect(input.value).toBe('中');
    expect(draft.dirty).toBe(false);
  });
});

describe('parseStrictInteger', () => {
  it.each(['', ' ', '+2', '2.0', '2s', '1e1', '0x10', '1 2', '１２', 'Infinity', 'NaN'])('rejects %j', text => {
    expect(parseStrictInteger(text, 0, 20)).toBeNull();
  });

  it('accepts whole decimal input within inclusive bounds without losing precision', () => {
    expect(parseStrictInteger(' 005 ', 5, 10)).toBe(5);
    expect(parseStrictInteger('10', 5, 10)).toBe(10);
    expect(parseStrictInteger('-2', -2, 2)).toBe(-2);
    expect(parseStrictInteger('4', 5, 10)).toBeNull();
    expect(parseStrictInteger('11', 5, 10)).toBeNull();
    expect(parseStrictInteger('9007199254740993', 0, Infinity)).toBeNull();
  });
});
