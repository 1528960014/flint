import { searchTurnIdAtOrdinal } from '@/domains/parity-extras/searchHistory';
import { revealTurn } from '@/domains/stores/searchTarget';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import {
  isCurrentSearchScope,
  searchSessionContent,
  selectContentSession,
  type SessionSearchScope,
} from '@/domains/sessionContentSearch';

type ContentResult = Awaited<ReturnType<typeof searchSessionContent>> & { error?: string };
const EMPTY: ContentResult = { hits: [], truncated: false };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useSessionContentSearch(query: string, scope: SessionSearchScope | null) {
  const [result, setResult] = useState<ContentResult | null>(null);
  const [revision, setRevision] = useState(0);
  const retry = () => setRevision(n => n + 1);
  const search = useRef<AbortController | null>(null);
  const selection = useRef<AbortController | null>(null);
  const cancel = useCallback(() => {
    search.current?.abort();
    selection.current?.abort();
  }, []);

  // Invalidate both visible results and pending selections before the new
  // query/workspace paints. Some hosts still complete an aborted RPC.
  useLayoutEffect(() => {
    setResult(null);
    if (!query || !scope) return;
    const controller = new AbortController();
    search.current = controller;
    const current = () => !controller.signal.aborted && isCurrentSearchScope(scope);
    const timer = window.setTimeout(async () => {
      if (!current()) return;
      try {
        const next = await searchSessionContent(query, scope, controller.signal);
        if (current()) setResult(next);
      } catch (error) {
        if (current()) setResult({ ...EMPTY, error: '会话内容搜索失败：' + message(error) });
      }
    }, 200);
    return () => {
      window.clearTimeout(timer);
      cancel();
    };
  }, [query, scope, cancel, revision]);

  async function openHit(sessionId: string, turnId?: string, turnIndex?: number) {
    if (!scope || !search.current || search.current.signal.aborted) return false;
    selection.current?.abort();
    const controller = new AbortController();
    selection.current = controller;
    const current = () => !controller.signal.aborted && isCurrentSearchScope(scope);
    try {
      if (!turnId && turnIndex !== undefined) {
        turnId = await searchTurnIdAtOrdinal(scope, sessionId, turnIndex, controller.signal);
        if (!current()) return false;
      }
      await selectContentSession(sessionId, scope, controller.signal);
      if (current() && turnId) revealTurn({ ...scope, sessionId, turnId });
      return current();
    } catch (error) {
      if (current()) setResult(prev => ({ ...(prev ?? EMPTY), error: '打开会话失败：' + message(error) }));
      return false;
    }
  }

  return { ...(result ?? EMPTY), pending: Boolean(query && scope && !result), cancel, openHit, retry };
}
