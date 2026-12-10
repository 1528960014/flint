import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { calendarSummary, dailyActivity } from './calendar';
import { readWindow, readRoster, readCatalogCount, errorLabel, listenToLedger } from './homeSource';
import type { LedgerFilter, RangeDays } from './ledger';

type Loader<T> = (signal: AbortSignal) => Promise<T>;
type ReadResult<T> = { value: T; error?: never } | { value?: never; error: string };
type Refreshers = Set<() => void>;

function useRead<T>(load: Loader<T> | null, refreshers: Refreshers) {
  const [result, setResult] = useState<{ load: Loader<T>; result: ReadResult<T> } | null>(null);
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    const { signal } = controller;
    let inFlight = false, dirty = false;
    const read = async () => {
      if (signal.aborted) return;
      if (inFlight) { dirty = true; return; }
      inFlight = true;
      do {
        dirty = false;
        try {
          const value = await load(signal);
          if (!signal.aborted) setResult({ load, result: { value } });
        } catch (error) {
          if (!signal.aborted) setResult({ load, result: { error: errorLabel(error) } });
        }
      } while (dirty && !signal.aborted);
      inFlight = false;
    };
    refreshers.add(read);
    // StrictMode may release this reader before its first dispatch.
    queueMicrotask(read);
    return () => { refreshers.delete(read); controller.abort(); };
  }, [load, refreshers]);
  // Never flash the previous range/selection while effects are being replaced.
  return load && result?.load === load ? result.result : null;
}

export function useHomeTelemetry(days: RangeDays, timeZone: string, { assistantId, workspaceId, channelKey }: LedgerFilter) {
  const ledgerReads = useRef<Refreshers>(new Set()).current;
  const catalogReads = useRef<Refreshers>(new Set()).current;
  const filter = useMemo(() => ({
    ...(assistantId && { assistantId }), ...(workspaceId && { workspaceId }), ...(channelKey && { channelKey }),
  }), [assistantId, workspaceId, channelKey]);
  const annual = useCallback((signal: AbortSignal) => readWindow(365, timeZone, filter, signal), [timeZone, filter]);
  const period = useCallback((signal: AbortSignal) => readWindow(days, timeZone, filter, signal), [days, timeZone, filter]);
  const sessions = useCallback((signal: AbortSignal) => readCatalogCount(workspaceId!, signal), [workspaceId]);

  const year = useRead(annual, ledgerReads);
  const shorter = useRead(days === 365 ? null : period, ledgerReads);
  const roster = useRead(readRoster, catalogReads);
  // No N-workspace scan; the catalog panel is opt-in and independent of token events.
  const catalog = useRead(workspaceId ? sessions : null, catalogReads);

  const refresh = useCallback(() => {
    ledgerReads.forEach(read => read());
    catalogReads.forEach(read => read());
  }, [ledgerReads, catalogReads]);

  const [eventsDegraded, setEventsDegraded] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let first = 0, includeCatalog = false;
    const invalidate = (catalog = false) => {
      includeCatalog ||= catalog;
      if (timer === undefined) first = Date.now();
      else clearTimeout(timer);
      // Trailing debounce; a continuously active ledger still advances. Each
      // reader has only one in-flight request and at most one pending reread.
      timer = setTimeout(() => {
        timer = undefined;
        ledgerReads.forEach(read => read());
        if (includeCatalog) catalogReads.forEach(read => read());
        includeCatalog = false;
      }, Math.max(0, Math.min(500, first + 3000 - Date.now())));
    };
    const subscription = listenToLedger(() => invalidate(), () => invalidate(true));
    setEventsDegraded(subscription.degraded);
    // Catch up after sleeping through a date boundary without a polling timer.
    const onVisible = () => { if (document.visibilityState === 'visible') invalidate(true); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      subscription.dispose();
      clearTimeout(timer);
    };
  }, [ledgerReads, catalogReads]);

  const calendar = useMemo(() => year?.value ? calendarSummary(year.value.stats, year.value.request) : null, [year]);
  const shortActivity = useMemo(() => shorter?.value ? dailyActivity(shorter.value.stats, shorter.value.request) : null, [shorter]);
  return { period: days === 365 ? year : shorter, activity: days === 365 ? calendar : shortActivity,
    year, calendar, roster, catalog, refresh, eventsDegraded };
}
