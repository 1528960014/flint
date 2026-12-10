import { useEffect, useRef, useState } from 'react';
import { reportOrchestrationError } from '@/domains/stores/orchestrationStore';

export const messageOf = (e: unknown) => e instanceof Error ? e.message : String(e);
interface Query<T> { key: string; data?: T; error?: string; loading: boolean }

/** Retain data during same-key refresh, never across missions, searches or assistants. */
export function useSceneRead<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>, revision?: number | null) {
  const [result, setResult] = useState<Query<T> | null>(null);
  useEffect(() => {
    if (key === null) { setResult(null); return; }
    const controller = new AbortController();
    setResult(prev => ({ key, loading: true, data: prev?.key === key ? prev.data : undefined }));
    void load(controller.signal).then(
      data => { if (!controller.signal.aborted) setResult({ key, data, loading: false }); },
      e => { if (!controller.signal.aborted) setResult({ key, error: messageOf(e), loading: false }); },
    );
    return () => controller.abort();
  }, [key, load, revision]);
  return result && result.key === key ? result : { loading: key !== null, data: undefined, error: undefined };
}

/** Commands aren't replayable reads. Lock synchronously as well as disabling the controls. */
export function useSceneAction() {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (work: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try { await work(); }
    catch (e) { setError(messageOf(e)); reportOrchestrationError(e); }
    finally { lock.current = false; setBusy(false); }
  };
  return { busy, error, run };
}
