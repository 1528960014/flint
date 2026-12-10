import { daemonEventStream, daemonRpc, daemonSdk, DaemonSdkError } from '@/daemon-sdk';
import { rangeRequest } from './calendar';
import {
  assertFilterApplied, parseLedger, UnsupportedLedgerFilter,
  type AssistantIdentity, type LedgerFilter, type RangeDays,
} from './ledger';

export async function readWindow(days: RangeDays, timeZone: string, filter: LedgerFilter, signal: AbortSignal) {
  const request = { ...rangeRequest(days, new Date(), timeZone), ...filter };
  const raw = await daemonRpc.invoke<unknown>('get_token_usage_statistics', { request },
    { signal, idempotent: true, timeoutTier: 'heavy' });
  const stats = parseLedger(raw);
  assertFilterApplied(stats, filter);
  return { request, stats };
}

const unsupported = (e: unknown) => e instanceof DaemonSdkError && e.kind === 'METHOD_NOT_FOUND';
export function readRoster(signal: AbortSignal): Promise<AssistantIdentity[]> {
  return daemonSdk.workspace.listAssistantIdentities(signal);
}

export async function readCatalogCount(workspaceId: string, signal: AbortSignal) {
  // Lifetime summaries are not period statistics. Count only published session IDs.
  const sessions = await daemonSdk.sessions.list({ workspaceId }, signal);
  return new Set(sessions.map(row => row.sessionId)).size;
}

export function errorLabel(e: unknown) {
  if (e instanceof UnsupportedLedgerFilter) return '当前主机无法确认精确归属，未显示未筛选的账本。';
  if (unsupported(e) || (e instanceof Error && e.message.includes('token_usage_statistics_unsupported'))) {
    return '当前主机不支持此账本维度。';
  }
  if (e instanceof DaemonSdkError && e.kind === 'DISCONNECTED') return '尚未连接到flint-daemon。';
  return '未能读取账本数据，请稍后重试。';
}

export function listenToLedger(invalidate: () => void, reconnect: () => void) {
  let active = true, degraded = false;
  const change = () => { if (active) invalidate(); };
  const disposers: Array<() => void> = [];
  for (const attach of [
    () => daemonEventStream.listen('token_usage://recorded', change),
    () => daemonEventStream.listen('token_usage://reset', change),
    () => daemonEventStream.onLagged(change),
    () => daemonEventStream.onStateChange(state => { if (active && state === 'ready') reconnect(); }),
  ]) {
    try { disposers.push(attach()); } catch { degraded = true; }
  }
  return { degraded, dispose() {
    active = false;
    for (const off of disposers.splice(0)) {
      try { off(); } catch { /* A closing preload can release a listener first. Still release the others. */ }
    }
  } };
}
