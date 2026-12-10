import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  PortForwardAdapter, PortForwardDialogProps, PortForwardRecord, PortForwardRequest, PortForwardTarget,
} from './PortForwardDialogProps';

type ReadRows<T> = (signal: AbortSignal) => Promise<readonly T[]>;
function useRows<T>(load: ReadRows<T>, enabled: boolean, revision: number): { rows?: readonly T[]; error?: true } {
  const [result, setResult] = useState<{ load: ReadRows<T>; revision: number; rows?: readonly T[]; error?: true }>();
  useEffect(() => {
    if (!enabled) { setResult(undefined); return; }
    const owner = new AbortController();
    async function read() {
      try {
        const rows = await load(owner.signal);
        if (!owner.signal.aborted) setResult({ load, revision, rows });
      } catch {
        if (!owner.signal.aborted) setResult({ load, revision, error: true });
      }
    }
    void read();
    return () => owner.abort();
  }, [enabled, load, revision]);
  return enabled && result?.load === load && result.revision === revision ? result : {};
}

function matchesStart(row: PortForwardRecord, target: PortForwardTarget, request: PortForwardRequest) {
  return !!row.id && row.connectionId === target.connectionId && row.direction === 'local' &&
    row.remoteHost === request.remoteHost && row.remotePort === request.remotePort &&
    Number.isInteger(row.localPort) && row.localPort > 0 && row.localPort <= 65535 &&
    (request.exposeOnLan ? ['0.0.0.0', '::'] : ['127.0.0.1', '::1']).includes(row.localHost);
}

export function usePortForwardData(target: PortForwardTarget, adapter: PortForwardAdapter,
  portProbeReady: boolean, forwarding: PortForwardDialogProps['forwarding']) {
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(r => r + 1);
  const probe = useCallback((signal: AbortSignal) => adapter.probe(target, signal), [adapter, target]);
  const list = useCallback(async (signal: AbortSignal) => {
    const rows = (await adapter.list(target, signal)).filter(row => row.connectionId === target.connectionId);
    if (rows.some(row => !row.id) || new Set(rows.map(row => row.id)).size !== rows.length) throw new Error('Invalid records');
    return rows;
  }, [adapter, target]);
  const listeners = useRows(probe, portProbeReady, revision);
  const forwards = useRows(list, forwarding !== 'unsupported', revision);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const flight = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    setPending(false); setNotice(undefined);
    return () => { flight.current = null; };
  }, [adapter, target, forwarding]);
  async function mutate(action: () => Promise<string>) {
    if (flight.current || forwarding !== 'live') return;
    const ticket = Symbol();
    flight.current = ticket;
    setPending(true); setNotice(undefined);
    try {
      const text = await action();
      if (flight.current === ticket) setNotice({ text });
    } catch {
      if (flight.current === ticket) setNotice({ text: '未取得匹配的成功回执，请核对宿主绑定地址和转发记录。不会自动重试。', error: true });
    } finally {
      if (flight.current === ticket) { flight.current = null; setPending(false); refresh(); }
    }
  }
  const start = (request: PortForwardRequest) => mutate(async () => {
    const row = await adapter.start(target, request);
    if (!matchesStart(row, target, request) || row.lastError) throw new Error('Unconfirmed forward');
    return `宿主返回本地绑定 ${row.localHost}:${row.localPort}；尚未验证端到端可达性。`;
  });
  const stop = async (id: string) => {
    if (!forwards.rows?.some(row => row.id === id && row.direction === 'local')) return;
    await mutate(async () => {
      await adapter.stop(target, id);
      return '宿主已处理停止请求，请核对更新后的记录。';
    });
  };
  return { listeners, forwards, pending, notice, refresh, start, stop };
}
