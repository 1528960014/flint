// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettingsApply } from './useSettingsApply';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

type Writer = (value: string) => Promise<unknown> | void;
let root: Root;
let setting: ReturnType<typeof useSettingsApply<string>>;

function Probe({ value, onCommit }: { value: string; onCommit: Writer }) {
  setting = useSettingsApply({ value, onCommit });
  return null;
}

function render(onCommit: Writer, value = 'initial') {
  act(() => root.render(<React.StrictMode><Probe value={value} onCommit={onCommit} /></React.StrictMode>));
}

function apply(value: string) {
  let request!: Promise<boolean>;
  act(() => { request = setting.apply(value); });
  return request;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.createElement('div'));
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useSettingsApply', () => {
  it('applies immediately, coalesces identical pending writes and expires only the latest saved badge', async () => {
    vi.useFakeTimers();
    const write = deferred();
    const writer = vi.fn(() => write.promise);
    render(writer);
    const request = apply('first');
    expect(setting).toMatchObject({ value: 'first', pending: true, saved: false, error: null });
    expect(apply('first')).toBe(request);
    expect(writer).toHaveBeenCalledTimes(1);
    await act(async () => { write.resolve(); expect(await request).toBe(true); });
    expect(setting).toMatchObject({ value: 'first', pending: false, saved: true });
    act(() => { vi.advanceTimersByTime(1500); });
    render(vi.fn());
    await act(async () => { expect(await setting.apply('second')).toBe(true); });
    act(() => { vi.advanceTimersByTime(1999); });
    expect(setting.saved).toBe(true);
    act(() => { vi.advanceTimersByTime(1); });
    expect(setting).toMatchObject({ saved: false, value: 'second' });
  });

  it('keeps optimism during refresh, rolls back to that refresh, and retries with the current writer', async () => {
    const first = deferred();
    const retry = deferred();
    const writer = vi.fn(() => retry.promise);
    render(() => first.promise);
    const request = apply('mine');
    render(writer, 'refreshed');
    expect(setting).toMatchObject({ value: 'mine', pending: true });
    await act(async () => { first.reject(new Error('offline')); expect(await request).toBe(false); });
    expect(setting).toMatchObject({ value: 'refreshed', pending: false, saved: false, error: 'offline' });
    act(() => { setting.retry(); setting.retry(); });
    expect(writer).toHaveBeenCalledTimes(1);
    expect(writer).toHaveBeenCalledWith('mine');
    expect(setting).toMatchObject({ value: 'mine', pending: true, error: null });
    await act(async () => { retry.resolve(); });
    expect(setting).toMatchObject({ value: 'mine', saved: true, pending: false });
    render(writer, 'external');
    expect(setting).toMatchObject({ value: 'external', saved: false });
    act(() => setting.retry());
    expect(writer).toHaveBeenCalledTimes(1);
  });

  it.each(['resolve', 'reject'] as const)('ignores a stale %s after a newer success', async outcome => {
    const slow = deferred();
    const fast = deferred();
    render(next => next === 'slow' ? slow.promise : fast.promise);
    const a = apply('slow');
    const b = apply('fast');
    await act(async () => { fast.resolve(); expect(await b).toBe(true); });
    await act(async () => {
      if (outcome === 'resolve') slow.resolve();
      else slow.reject(new Error('stale'));
      expect(await a).toBe(false);
    });
    expect(setting).toMatchObject({ value: 'fast', pending: false, saved: true, error: null });
  });

  it('does not settle the newest request early and rolls back to the last confirmed write', async () => {
    const a = deferred();
    const b = deferred();
    render(next => next === 'a' ? a.promise : b.promise);
    apply('a');
    const request = apply('b');
    await act(async () => { a.resolve(); });
    expect(setting).toMatchObject({ value: 'b', pending: true, saved: false, error: null });
    await act(async () => { b.reject(new Error('denied')); expect(await request).toBe(false); });
    expect(setting).toMatchObject({ value: 'a', pending: false, saved: false, error: 'denied' });
  });

  it('preserves a newer failure and retry target when a superseded success arrives last', async () => {
    const slow = deferred();
    const writer = vi.fn((next: string) => {
      if (next === 'old') return slow.promise;
      throw new Error('blocked');
    });
    render(writer);
    apply('old');
    await act(async () => { expect(await setting.apply('new')).toBe(false); });
    await act(async () => { slow.resolve(); });
    expect(setting).toMatchObject({ value: 'initial', error: 'blocked', pending: false });
    await act(async () => { setting.retry(); });
    expect(writer).toHaveBeenLastCalledWith('new');
    expect(setting.value).toBe('initial');
  });

  it('preserves string rejections from host commands without losing a falsy retry value', async () => {
    const writer = vi.fn().mockImplementationOnce(() => { throw 'host rejected'; });
    render(writer);
    await act(async () => { expect(await setting.apply('')).toBe(false); });
    expect(setting).toMatchObject({ value: 'initial', error: 'host rejected', saved: false, pending: false });
    await act(async () => { setting.retry(); });
    expect(writer).toHaveBeenNthCalledWith(2, '');
    expect(setting).toMatchObject({ value: '', error: null, saved: true });
  });

  it('syncs optimistic state to normalized value when host clamps back', async () => {
    const writer = vi.fn(async () => undefined);
    act(() => root.render(
      <React.StrictMode>
        <ProbeWrapper value="16" onCommit={writer} normalize={v => String(Math.min(16, Number(v)))} />
      </React.StrictMode>,
    ));
    await act(async () => { expect(await setting.apply('32')).toBe(true); });
    expect(setting).toMatchObject({ value: '16', saved: true, error: null });
  });
});

function ProbeWrapper(props: { value: string; onCommit: Writer; normalize?: (next: string) => string }) {
  setting = useSettingsApply(props);
  return null;
}
