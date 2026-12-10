import { useLayoutEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { Button } from '@/ui/primitives';
import { exportReviewToDevice } from '@/domains/document-tools/localExport';
import type { PdfReviewSession } from '@/domains/document-tools/pdf/PdfReviewSession';

export interface AnnotatedExportProps {
  session: PdfReviewSession;
  base: Uint8Array;
  disabled?: boolean;
  onStatus?: (message: string) => void;
}

/** No PDF.js dependency. Clicking Export, not rendering the button, opens pdf-lib. */
export function AnnotatedExport({ session, base, disabled, onStatus }: AnnotatedExportProps) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const lifetime = useRef<AbortController | null>(null), pending = useRef(false);
  useLayoutEffect(() => {
    const lease = new AbortController(); lifetime.current = lease;
    pending.current = false; setBusy(false); setStatus('');
    return () => lease.abort();
  }, [session, base]);
  async function download() {
    if (pending.current) return;
    const lease = lifetime.current;
    const active = () => !!lease && !lease.signal.aborted;
    pending.current = true; setBusy(true);
    const report = (message: string) => {
      if (active()) (onStatus ?? setStatus)(message);
    };
    try {
      const outcome = await exportReviewToDevice(session, base, active);
      if (outcome === 'saved') report('Saved to this device');
      if (outcome === 'download-started') report('Browser download started');
    } catch (error) { report(String(error)); }
    finally { if (active()) { pending.current = false; setBusy(false); } }
  }
  return <><Button size="sm" disabled={busy || disabled} onClick={() => void download()}>
    <Download size={14} />Export to this device</Button>
    {!onStatus && status && <span role="status" className="text-sm text-text-muted">{status}</span>}</>;
}
