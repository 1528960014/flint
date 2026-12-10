import { useEffect, useState } from 'react';
import { errorText } from '@/domains/visual-tools/scope';

type Result<T> = { status: 'loading' } | { status: 'ready'; value: T } | { status: 'error'; error: string };
/** Pass a useCallback-stable operation. A changed input is stale *during render*,
 * not one paint later in effect cleanup. Every uncancelable import checks the signal. */
export function useVisualTask<T>(task: (signal: AbortSignal) => Promise<T>): Result<T> {
  const [result, set] = useState<{ task: typeof task; result: Result<T> }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.resolve().then(() => { signal.throwIfAborted(); return task(signal); }).then(
      value => { if (!signal.aborted) set({ task, result: { status: 'ready', value } }); },
      e => { if (!signal.aborted) set({task, result: {status:'error', error:errorText(e)}}); },
    );
    return () => controller.abort();
  }, [task]);
  return result?.task === task ? result.result : {status:'loading'};
}
