import { useEffect, useRef, useState } from 'react';

export function useCopyFeedback(value: string) {
  const [status, setStatus] = useState<'ready' | 'copied' | 'failed'>('ready');
  const seq = useRef({ generation: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    setStatus('ready');
    const owner = seq.current;
    return () => { ++owner.generation; clearTimeout(timer.current); };
  }, [value]);
  const copy = async () => {
    clearTimeout(timer.current);
    const current = ++seq.current.generation;
    try {
      await navigator.clipboard.writeText(value);
      if (seq.current.generation === current) setStatus('copied');
    } catch {
      if (seq.current.generation === current) setStatus('failed');
    }
    if (seq.current.generation === current) timer.current = setTimeout(() => setStatus('ready'), 1500);
  };
  return { status, copy };
}
