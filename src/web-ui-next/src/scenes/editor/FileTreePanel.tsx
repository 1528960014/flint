import { ChevronDown, ChevronRight, FileCode2, Folder, FolderOpen, RefreshCw, Search } from 'lucide-react';
import { useDeferredValue, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DirectoryEntryNode } from '@/daemon-sdk/types/workspace';
import { Button, EmptyState, Input, LayoutList, MotionProvider, cn } from '@/ui';
import { fileTreeRows, type FileTreeRow } from './fileTreeRows';

export interface FileTreePanelProps {
  rootPath: string; directoryCache: Record<string, DirectoryEntryNode[]>; expandedDirs: Record<string, boolean>;
  loadingDirs: Record<string, boolean>; activeFilePath: string | null; dirtyFiles: ReadonlySet<string>;
  onToggleDir: (dirPath: string) => void; onSelectFile: (filePath: string) => void; onRefresh: () => void;
}
const ROW = 24, OVERSCAN = 4;
export function FileTreePanel({ rootPath, directoryCache, expandedDirs, loadingDirs, activeFilePath,
  dirtyFiles, onToggleDir, onSelectFile, onRefresh }: FileTreePanelProps) {
  const [query, setQuery] = useState('');
  const filter = useDeferredValue(query.trim().toLowerCase());
  const rows = useMemo(() => fileTreeRows(rootPath, directoryCache, expandedDirs, loadingDirs, filter),
    [rootPath, directoryCache, expandedDirs, loadingDirs, filter]);
  const host = useRef<HTMLDivElement>(null), pendingFocus = useRef<string | null>(null);
  const [cursor, setCursor] = useState(''), [top, setTop] = useState(0), [height, setHeight] = useState(480);
  const bulk = rows.length > 64;
  const focusIndex = rows.findIndex(r => r.id === cursor);
  const roving = focusIndex >= 0 ? focusIndex : rows.findIndex(r => r.entry);
  const current = rows[roving]?.id;
  const previousBulk = useRef(bulk);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    function measure() { setHeight(el!.clientHeight || 480); }
    measure();
    const obs = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    obs?.observe(el); return () => obs?.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    if (el.scrollTop !== top) setTop(el.scrollTop);
    const switched = previousBulk.current !== bulk;
    previousBulk.current = bulk;
    const path = pendingFocus.current ?? (switched && cursor && document.activeElement === document.body ? current : null);
    if (!path) return;
    const item = Array.from(el.querySelectorAll<HTMLElement>('[data-tree-entry]')).find(b => b.dataset.treeEntry === path);
    if (item) { pendingFocus.current = null; item.focus({ preventScroll: true }); }
  }, [top, bulk, cursor, current, rows]);
  function focus(index: number) {
    const row = rows[index], el = host.current;
    if (!row?.entry || !el) return;
    if (index * ROW < el.scrollTop) el.scrollTop = index * ROW;
    else if ((index + 1) * ROW > el.scrollTop + height) el.scrollTop = (index + 1) * ROW - height;
    pendingFocus.current = row.id; setTop(el.scrollTop); setCursor(row.id);
  }
  const render = (r: FileTreeRow, index: number) => {
    const entry = r.entry;
    if (!entry) return <span role="status" className="flex h-6 items-center text-xs text-text-muted"
      style={{ paddingInlineStart: r.depth * 14 + 12 }}>{r.message}</span>;
    const active = activeFilePath === r.id;
    const Chevron = r.expanded ? ChevronDown : ChevronRight, Icon = entry.isDirectory ? r.expanded ? FolderOpen : Folder : FileCode2;
    return <button type="button" role="treeitem" data-tree-entry={r.id} aria-level={r.depth + 1}
      tabIndex={current === r.id ? 0 : -1} aria-expanded={entry.isDirectory ? r.expanded : undefined}
      aria-selected={active} title={r.id} onFocus={() => setCursor(r.id)}
      onClick={() => entry.isDirectory ? onToggleDir(r.id) : onSelectFile(r.id)}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        let step = 0, target = index;
        if (e.key === 'ArrowDown') step = 1;
        else if (e.key === 'ArrowUp') step = -1;
        else if (e.key === 'Home') { target = -1; step = 1; }
        else if (e.key === 'End') { target = rows.length; step = -1; }
        else if (e.key === 'ArrowLeft') {
          if (r.expanded && !filter) onToggleDir(r.id); else focus(rows.findIndex(p => p.id === r.parent));
        } else if (e.key === 'ArrowRight' && entry.isDirectory) {
          if (!r.expanded) onToggleDir(r.id); else if (rows[index + 1]?.parent === r.id) focus(index + 1);
        } else return;
        if (step) { do { target += step; } while (rows[target] && !rows[target]!.entry); focus(target); }
        e.preventDefault();
      }}
      style={{ paddingInlineStart: r.depth * 14 + 8, height: ROW }}
      className={cn('flint-focus-inset flex w-full items-center gap-1.5 rounded-md pe-2 text-left text-xs transition-colors',
        active ? 'bg-selection font-medium text-text' : 'text-text-muted hover:bg-hover-wash hover:text-text')}>
      {entry.isDirectory ? <Chevron className="size-3.5 shrink-0" /> : <span className="w-3.5 shrink-0" />}
      <Icon className={cn('size-3.5 shrink-0', entry.isDirectory ? 'text-accent' : 'text-info')} />
      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
      {dirtyFiles.has(r.id) && <span aria-label="未保存" className="size-1.5 shrink-0 rounded-full bg-accent" />}
    </button>;
  };
  const first = Math.max(0, Math.min(rows.length - 1, Math.floor(top / ROW)) - OVERSCAN);
  const visible = bulk ? rows.slice(first, first + Math.ceil(height / ROW) + OVERSCAN * 2 + 1)
    .map((row, i) => ({ row, index: first + i })) : [];
  // Keep the one roving focus target alive if the pointer scrolls it offscreen.
  if (bulk && roving >= 0 && !visible.some(v => v.index === roving)) visible.push({ row: rows[roving]!, index: roving });
  return <aside data-editor-file-tree="true" className="flex h-full w-60 shrink-0 flex-col border-e-[length:var(--flint-hairline)] border-border bg-sidebar">
    <header className="flex items-center justify-between gap-2 border-b-[length:var(--flint-hairline)] border-border px-2.5 py-2">
      <span className="truncate text-meta font-semibold uppercase tracking-wider text-text-muted" title={rootPath}>
        {rootPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? rootPath}</span>
      <Button variant="ghost" size="icon" onClick={onRefresh} title="刷新文件树" className="size-6"><RefreshCw size={14} /></Button>
    </header>
    <div className="border-b-[length:var(--flint-hairline)] border-border px-2 py-1.5"><div className="relative flex items-center">
      <Search className="pointer-events-none absolute start-2 size-3.5 text-text-muted" />
      <Input value={query} onChange={e => setQuery(e.target.value)} placeholder="过滤文件…" aria-label="过滤文件" className="h-7 ps-7 text-xs" />
    </div></div>
    <div ref={host} className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5" onScroll={e => { if (bulk) setTop(e.currentTarget.scrollTop); }}>
      {!rows.length ? <EmptyState kind="no-match" title="没有匹配的文件" /> : bulk ?
        <ul role="tree" aria-label="工作区文件" className="relative" style={{ height: rows.length * ROW }}>
          {visible.map(({ row, index }) => <li role="none" key={row.id} className="absolute inset-x-0" style={{ top: index * ROW }}>
            {render(row, index)}</li>)}
        </ul> :
        <MotionProvider features="max"><LayoutList items={rows} getKey={r => r.id} renderItem={render}
          role="tree" aria-label="工作区文件" className="min-w-0" /></MotionProvider>}
    </div>
  </aside>;
}
