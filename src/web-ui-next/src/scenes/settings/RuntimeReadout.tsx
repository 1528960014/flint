import { useEffect, useState, type ReactNode } from 'react';
import { Card, Button } from '@/ui';

export function RuntimeReadout<T>({ title, read, children }: {
  title: string; read: (signal: AbortSignal) => Promise<T>; children: (value: T) => ReactNode;
}) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [revision, retry] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    setError(''); setValue(null);
    void read(ctrl.signal).then(v => { if (!ctrl.signal.aborted) setValue(v); })
      .catch(err => { if (!ctrl.signal.aborted) setError(String(err)); });
    return () => ctrl.abort();
  }, [read, revision]);
  return <Card render={<section />} variant="outlined" className="space-y-2 p-4 text-xs">
    <div className="flex items-center justify-between">
      <h3 className="text-sm font-semibold">{title}</h3>
      <Button size="sm" variant="ghost" aria-label={'刷新' + title} onClick={() => retry(i => i+1)}>刷新</Button>
    </div>
    {error ? <p role="alert" className="text-danger">{error}</p> : value === null ? <p role="status">正在读取…</p> : children(value)}
  </Card>;
}
