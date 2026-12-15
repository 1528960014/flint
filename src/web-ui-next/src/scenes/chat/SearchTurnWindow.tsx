import { useEffect, useState } from 'react';
import type { SearchTarget } from '@/domains/stores/searchTarget';
import { loadSearchTurn } from '@/domains/parity-extras/searchHistory';

export function SearchTurnWindow({ target }: { target: SearchTarget }) {
  const [rows, setRows] = useState<Awaited<ReturnType<typeof loadSearchTurn>>>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void loadSearchTurn(target, controller.signal)
      .then(value => { if (!controller.signal.aborted) setRows(value); })
      .catch(e => { if (!controller.signal.aborted) setError(String(e)); });
    return () => controller.abort();
  }, [target]);
  return <section aria-label="命中回合（历史窗口）" data-slot="search-turn-window" tabIndex={0}
    className="max-h-[45%] overflow-auto border-b-[length:var(--flint-hairline)] border-border bg-surface px-4 py-2">
    {error ? <p role="alert">{error}</p> : !rows ? <p role="status">正在读取命中回合…</p> :
      !rows.length ? <p>此回合没有可显示的正文</p> : rows.map(item => <div key={item.itemId} className="py-1">
        <strong className="text-xs">{item.kind === 'user_text' ? '用户' : item.kind === 'assistant_text' ? '助手' : '记录'}</strong>
        <p className="whitespace-pre-wrap break-words">{item.text}</p></div>)}
  </section>;
}
