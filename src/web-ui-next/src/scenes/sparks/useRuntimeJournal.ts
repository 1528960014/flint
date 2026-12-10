import { useEffect, useState } from 'react';
import { daemonSdk } from '@/daemon-sdk';

export interface RuntimeLine { id: string; event: string; reason?: string; time: string }
export function useRuntimeJournal(selected: string | null) {
  const [lines, setLines] = useState<RuntimeLine[]>([]);
  useEffect(() => {
    function append(id: string, event: string, reason?: string) {
      const line = { id, event: event.slice(0, 160), reason: reason?.slice(0, 2048), time: new Date().toISOString() };
      setLines(rows => [...rows.slice(-199), line]);
    }
    const off = ['spark-worker-restarted', 'spark-worker-stopped', 'spark-recompiled'].map(event =>
      daemonSdk.events.listen<{ id?: string; sparkId?: string; reason?: string }>(event, payload => {
        const id = payload?.id ?? payload?.sparkId;
        if (typeof id === 'string') append(id, event, typeof payload.reason === 'string' ? payload.reason : undefined);
      }));
    if (selected) off.push(daemonSdk.events.listen<{appId: string; event: string; data?: unknown}>(
      'spark://worker-event:' + selected, p => {
        if (p?.appId !== selected || typeof p.event !== 'string') return;
        const message = typeof p.data === 'object' && p.data !== null && 'message' in p.data ? p.data.message : p.data;
        append(selected, p.event, typeof message === 'string' ? message : undefined);
      }));
    return () => off.forEach(fn => fn());
  }, [selected]);
  return lines;
}
