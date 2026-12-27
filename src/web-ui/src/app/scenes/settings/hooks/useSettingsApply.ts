import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

interface SettingsApplyOptions<T> {
  value: T;
  onCommit: (next: T) => Promise<unknown> | void;
  /** Optional canonicalizer when the host clamps or normalizes a committed value. */
  normalize?: (next: T) => T;
}

function formatApplyError(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  return typeof reason === 'string' ? reason : '';
}

interface ApplyState<T> {
  local: { value: T } | null;
  pending: boolean;
  saved: boolean;
  error: string | null;
}

/** One instance per setting and device activation. Only the latest request owns feedback. */
export function useSettingsApply<T>({ value, onCommit, normalize }: SettingsApplyOptions<T>) {
  const [state, setState] = useState<ApplyState<T>>({
    local: null, pending: false, saved: false, error: null,
  });
  const writer = useRef(onCommit);
  const normalizer = useRef(normalize);
  const baseline = useRef(value);
  const sequence = useRef(0);
  const confirmed = useRef(0);
  const pending = useRef<{ next: T; result: Promise<boolean> } | null>(null);
  const failed = useRef<{ next: T } | null>(null);

  useLayoutEffect(() => {
    writer.current = onCommit;
    normalizer.current = normalize;
  }, [normalize, onCommit]);
  useLayoutEffect(() => () => {
    sequence.current++;
    pending.current = null;
  }, []);

  useLayoutEffect(() => {
    // Refresh the rollback target without displacing a pending selection.
    baseline.current = value;
    confirmed.current = sequence.current;
    if (pending.current) return;
    setState(previous => !previous.local || Object.is(previous.local.value, value)
      ? previous
      : { ...previous, local: null, saved: false });
  }, [value]);

  useEffect(() => {
    if (!state.saved) return;
    const timer = setTimeout(() => {
      setState(current => current === state ? { ...current, saved: false } : current);
    }, 2000);
    return () => clearTimeout(timer);
  }, [state]);

  const apply = useCallback((next: T): Promise<boolean> => {
    if (pending.current && Object.is(pending.current.next, next)) return pending.current.result;
    const id = ++sequence.current;
    failed.current = null;
    setState({ local: { value: next }, pending: true, saved: false, error: null });

    // Await even synchronous exceptions so the in-flight entry is installed first.
    const write = async () => { await writer.current(next); };
    const result = write().then(() => {
      const committed = normalizer.current ? normalizer.current(next) : next;
      // An earlier success can still supply the rollback target for a newer
      // in-flight edit, but never replace a refresh or a settled newer result.
      if (pending.current && id > confirmed.current) {
        confirmed.current = id;
        baseline.current = committed;
      }
      if (id !== sequence.current) return false;
      pending.current = null;
      baseline.current = committed;
      setState({ local: { value: committed }, pending: false, saved: true, error: null });
      return true;
    }, reason => {
      if (id !== sequence.current) return false;
      pending.current = null;
      confirmed.current = id;
      failed.current = { next };
      setState({
        local: { value: baseline.current }, pending: false, saved: false,
        error: formatApplyError(reason),
      });
      return false;
    });
    pending.current = { next, result };
    return result;
  }, []);

  const retry = useCallback(() => {
    if (failed.current) void apply(failed.current.next);
  }, [apply]);

  const { local, ...feedback } = state;
  return { value: local ? local.value : value, ...feedback, apply, retry };
}
