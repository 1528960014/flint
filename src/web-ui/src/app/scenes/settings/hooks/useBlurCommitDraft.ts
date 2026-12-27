import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent, CompositionEvent, KeyboardEvent } from 'react';

interface BlurCommitOptions {
  value: string;
  onCommit: (next: string) => Promise<unknown> | void;
  onCancel?: () => void;
  validate?: (text: string) => string | null;
}

function formatDraftError(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  return typeof reason === 'string' ? reason : '';
}

/** Complete decimal integers only; never truncate a prefix or round an unsafe integer. */
export function parseStrictInteger(text: string, min: number, max: number): number | null {
  const raw = text.trim();
  if (!/^-?\d+$/.test(raw)) return null;
  const number = Number(raw);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

interface Draft {
  baseline: string;
  text: string;
  dirty: boolean;
  error: string | null;
  saved: boolean;
  pending: { text: string; result: Promise<boolean> } | null;
}

export function useBlurCommitDraft({ value, onCommit, onCancel, validate }: BlurCommitOptions) {
  const [state, setState] = useState<Draft>({
    baseline: value, text: value, dirty: false, error: null, saved: false, pending: null,
  });
  // DOM events (especially Enter -> blur) and leave guards can run before React
  // paints. Read the same synchronous snapshot in all three entry points.
  const current = useRef(state);
  const focused = useRef(false);
  const composing = useRef(false);
  const deferredBlur = useRef(false);
  const callbacks = useRef({ onCommit, onCancel, validate });
  const update = useCallback((patch: Partial<Draft>) => {
    current.current = { ...current.current, ...patch };
    setState(current.current);
  }, []);

  useLayoutEffect(() => { callbacks.current = { onCommit, onCancel, validate }; }, [onCommit, onCancel, validate]);
  useLayoutEffect(() => () => {
    current.current = { ...current.current, pending: null };
  }, []);

  useLayoutEffect(() => {
    const draft = current.current;
    if (value === draft.baseline) return;
    if (draft.pending || (draft.dirty && draft.text !== value)) {
      update({ baseline: value });
    } else {
      // A focused but untouched input is a snapshot, not an edit to write back.
      update({ baseline: value, text: focused.current ? draft.text : value,
        dirty: false, saved: false, error: null });
    }
  }, [value, update]);

  useEffect(() => {
    if (!state.saved) return;
    const timer = setTimeout(() => {
      if (current.current === state) update({ saved: false });
    }, 2000);
    return () => clearTimeout(timer);
  }, [state, update]);

  const reset = useCallback(() => {
    deferredBlur.current = false;
    composing.current = false;
    update({ text: current.current.baseline, dirty: false, pending: null, error: null, saved: false });
  }, [update]);

  const edit = useCallback((text: string) => {
    const draft = current.current;
    if (text === draft.text) return;
    update({ text, dirty: draft.pending !== null || text !== draft.baseline, error: null, saved: false });
  }, [update]);

  const commit = useCallback((): Promise<boolean> => {
    if (composing.current) return Promise.resolve(false);
    const { text, pending, dirty, baseline } = current.current;
    if (pending?.text === text) return pending.result;
    if (!dirty) {
      if (text !== baseline) update({ text: baseline });
      return Promise.resolve(true);
    }

    let error: string | null;
    try {
      error = callbacks.current.validate?.(text) ?? null;
    } catch (reason) {
      error = formatDraftError(reason);
    }
    if (error !== null) {
      update({ error, saved: false });
      return Promise.resolve(false);
    }

    const write = async () => { await callbacks.current.onCommit(text); };
    const result: Promise<boolean> = write().then(() => {
      const draft = current.current;
      if (draft.pending?.result !== result) return false;
      // Accept the new rollback point, not a saved badge for a newer edit.
      const changed = text !== draft.text;
      update({ baseline: text, pending: null, dirty: changed, saved: !changed });
      return !changed;
    }, reason => {
      const draft = current.current;
      if (draft.pending?.result !== result) return false;
      const changed = text !== draft.text;
      update({
        pending: null, dirty: draft.text !== draft.baseline,
        error: changed ? draft.error : formatDraftError(reason),
      });
      return false;
    });
    update({ pending: { text, result }, saved: false, error: null });
    return result;
  }, [update]);

  const retry = useCallback(() => {
    if (current.current.error !== null) void commit();
  }, [commit]);

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      reset();
      callbacks.current.onCancel?.();
    } else {
      void commit();
    }
    event.currentTarget.blur();
  }

  function onBlur() {
    focused.current = false;
    if (composing.current) {
      deferredBlur.current = true;
      return;
    }
    // An invalid Enter or failed save needs an explicit retry, not a second
    // request on the way to the retry button.
    if (current.current.error === null) void commit();
  }

  function onCompositionEnd(event: CompositionEvent<HTMLInputElement>) {
    composing.current = false;
    edit(event.currentTarget.value);
    if (deferredBlur.current) {
      deferredBlur.current = false;
      void commit();
    }
  }

  return {
    inputProps: {
      'data-settings-draft': 'true',
      'aria-invalid': state.error !== null,
      value: state.text,
      onFocus: () => { focused.current = true; deferredBlur.current = false; },
      onChange: (event: ChangeEvent<HTMLInputElement>) => edit(event.currentTarget.value),
      onCompositionStart: () => { composing.current = true; },
      onCompositionEnd,
      onKeyDown,
      onBlur,
    },
    pending: state.pending !== null,
    saved: state.saved,
    error: state.error,
    dirty: state.dirty,
    retry,
    commit,
    reset,
  };
}
