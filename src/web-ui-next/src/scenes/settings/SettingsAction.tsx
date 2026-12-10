import { useRef, useState } from 'react';
import { Button } from '@/ui';
import { useSectionDirty } from './useSectionDirty';

export function SettingsAction({ label, section, run, disabled = false }: {
  label: string; section: string; run(): Promise<string>; disabled?: boolean;
}) {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false), [result, setResult] = useState(''), [error, setError] = useState('');
  useSectionDirty(section + ':saving', busy);
  async function execute() {
    if (lock.current || disabled) return;
    lock.current = true; setBusy(true); setError(''); setResult('');
    try { setResult(await run()); }
    catch (e) { setError(String(e)); }
    finally { lock.current = false; setBusy(false); }
  }
  return <div data-slot="settings-action" className="space-y-1">
    <Button size="sm" disabled={busy || disabled} onClick={() => void execute()}>{busy ? '处理中…' : label}</Button>
    {result && <p role="status" className="break-words text-xs">{result}</p>}
    {error && <p role="alert" className="break-words text-xs text-danger">{error}</p>}
  </div>;
}
