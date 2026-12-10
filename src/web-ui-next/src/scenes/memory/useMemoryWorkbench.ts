import { useCallback, useEffect, useRef, useState } from 'react';
import { daemonSdk } from '@/daemon-sdk';
import {
  memoryApi,
  type MemoryContext,
  type MemoryScopeFilter,
  type MemorySearchResponse,
  type MemoryWorkbenchSnapshot,
} from './api';
import { errorText, type Query } from './presentation';

interface ReadState<T> {
  key: string;
  data?: T;
  error?: string;
  busy: boolean;
}

// Each result belongs to a particular context (keyed scene), scope and query. A late host
// reply must not repopulate the UI after switching scopes, even if the transport ignores abort.
export function useMemoryWorkbench(context: MemoryContext, scope: MemoryScopeFilter, query: Query) {
  const [revision, setRevision] = useState(0);
  const [list, setList] = useState<ReadState<MemoryWorkbenchSnapshot>>();
  const [search, setSearch] = useState<ReadState<MemorySearchResponse>>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refresh = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    setRevision(previous => previous + 1);
  }, []);
  useEffect(() => {
    const invalidate = () => {
      if (timer.current === undefined) timer.current = setTimeout(refresh, 60);
    };
    const unsubscribe = memoryApi.onUpdated(invalidate);
    // Updates can be lost while disconnected or when the host drops an event batch.
    const offLagged = daemonSdk.events.onLagged(invalidate);
    const offState = daemonSdk.events.onStateChange(state => { if (state === 'ready') invalidate(); });
    return () => {
      offState();
      offLagged();
      unsubscribe();
      clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [refresh]);

  useEffect(() => {
    const controller = new AbortController();
    setList(previous => ({
      key: scope, data: previous?.key === scope ? previous.data : undefined, busy: true,
    }));
    void memoryApi.list({ ...context, scope }, controller.signal).then(
      data => {
        if (!controller.signal.aborted) setList({ key: scope, data, busy: false });
      },
      error => {
        if (!controller.signal.aborted) setList({ key: scope, error: errorText(error), busy: false });
      },
    );
    return () => controller.abort();
  }, [context, scope, revision]);

  const hybridText = query.mode === 'hybrid' ? query.text.trim() : '';
  const searchKey = JSON.stringify([scope, hybridText]);
  useEffect(() => {
    if (!hybridText) return;
    const controller = new AbortController();
    setSearch(previous => ({
      key: searchKey, data: previous?.key === searchKey ? previous.data : undefined, busy: true,
    }));
    void memoryApi.search({ ...context, scope, query: hybridText, limit: 50 }, controller.signal).then(
      data => {
        if (!controller.signal.aborted) setSearch({ key: searchKey, data, busy: false });
      },
      error => {
        if (!controller.signal.aborted) setSearch({ key: searchKey, error: errorText(error), busy: false });
      },
    );
    return () => controller.abort();
  }, [context, scope, hybridText, searchKey, revision]);

  const currentList = list?.key === scope ? list : undefined;
  const currentSearch = hybridText && search?.key === searchKey ? search : undefined;
  return {
    snapshot: currentList?.data,
    search: currentSearch?.data,
    loading: !currentList || currentList.busy || Boolean(hybridText && (!currentSearch || currentSearch.busy)),
    error: currentList?.error ?? currentSearch?.error,
    refresh,
  };
}
