import { ChevronDown, ChevronRight, FileCode2, Folder, FolderOpen, RefreshCw, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { DirectoryEntryNode } from '@/daemon-sdk/types/workspace';
import { Button, Input, cn } from '@/ui';

export interface FileTreePanelProps {
  rootPath: string;
  directoryCache: Record<string, DirectoryEntryNode[]>;
  expandedDirs: Record<string, boolean>;
  loadingDirs: Record<string, boolean>;
  activeFilePath: string | null;
  dirtyFiles: ReadonlySet<string>;
  onToggleDir: (dirPath: string) => void;
  onSelectFile: (filePath: string) => void;
  onRefresh: () => void;
}

interface TreeBranchProps {
  dirPath: string;
  depth: number;
  filterQuery: string;
  directoryCache: Record<string, DirectoryEntryNode[]>;
  expandedDirs: Record<string, boolean>;
  loadingDirs: Record<string, boolean>;
  activeFilePath: string | null;
  dirtyFiles: ReadonlySet<string>;
  onToggleDir: (dirPath: string) => void;
  onSelectFile: (filePath: string) => void;
}

function matchesSubtree(
  entry: DirectoryEntryNode,
  query: string,
  directoryCache: Record<string, DirectoryEntryNode[]>,
): boolean {
  if (!query) return true;
  if (entry.name.toLowerCase().includes(query) || entry.path.toLowerCase().includes(query)) {
    return true;
  }
  if (!entry.isDirectory) return false;
  const children = directoryCache[entry.path];
  return children ? children.some(child => matchesSubtree(child, query, directoryCache)) : false;
}

const EMPTY_ENTRIES: readonly DirectoryEntryNode[] = [];

function TreeBranch({
  dirPath,
  depth,
  filterQuery,
  directoryCache,
  expandedDirs,
  loadingDirs,
  activeFilePath,
  dirtyFiles,
  onToggleDir,
  onSelectFile,
}: TreeBranchProps) {
  const entries = directoryCache[dirPath] ?? EMPTY_ENTRIES;
  const filtered = useMemo(
    () =>
      filterQuery
        ? entries.filter(entry => matchesSubtree(entry, filterQuery, directoryCache))
        : entries,
    [directoryCache, entries, filterQuery],
  );

  if (loadingDirs[dirPath] && entries.length === 0) {
    return (
      <div className="px-3 py-1 text-[11px] text-text-muted" style={{ paddingLeft: `${depth * 14 + 12}px` }}>
        加载中…
      </div>
    );
  }

  return (
    <>
      {filtered.map(entry => {
        const isExpanded = Boolean(expandedDirs[entry.path]) || Boolean(filterQuery && entry.isDirectory);
        const isActive = !entry.isDirectory && activeFilePath === entry.path;
        const isDirty = !entry.isDirectory && dirtyFiles.has(entry.path);
        return (
          <div key={entry.path}>
            <button
              type="button"
              data-tree-entry={entry.path}
              onClick={() => (entry.isDirectory ? onToggleDir(entry.path) : onSelectFile(entry.path))}
              style={{ paddingLeft: `${depth * 14 + 8}px` }}
              className={cn(
                'flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-xs transition-colors cursor-pointer',
                isActive
                  ? 'bg-selection text-text font-medium'
                  : 'text-text-muted hover:bg-surface-elevated hover:text-text',
              )}
              title={entry.path}
            >
              {entry.isDirectory ? (
                <>
                  {isExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  )}
                  {isExpanded ? (
                    <FolderOpen className="h-3.5 w-3.5 shrink-0 text-accent" />
                  ) : (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-accent/80" />
                  )}
                </>
              ) : (
                <>
                  <span className="w-3.5 shrink-0" />
                  <FileCode2 className="h-3.5 w-3.5 shrink-0 text-info/85" />
                </>
              )}
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
              {isDirty ? (
                <span
                  aria-label="未保存"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent"
                />
              ) : null}
            </button>

            {entry.isDirectory && isExpanded ? (
              <TreeBranch
                dirPath={entry.path}
                depth={depth + 1}
                filterQuery={filterQuery}
                directoryCache={directoryCache}
                expandedDirs={expandedDirs}
                loadingDirs={loadingDirs}
                activeFilePath={activeFilePath}
                dirtyFiles={dirtyFiles}
                onToggleDir={onToggleDir}
                onSelectFile={onSelectFile}
              />
            ) : null}
          </div>
        );
      })}
    </>
  );
}

export function FileTreePanel({
  rootPath,
  directoryCache,
  expandedDirs,
  loadingDirs,
  activeFilePath,
  dirtyFiles,
  onToggleDir,
  onSelectFile,
  onRefresh,
}: FileTreePanelProps) {
  const [query, setQuery] = useState('');
  const normalizedQuery = query.trim().toLowerCase();
  const rootName = rootPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? rootPath;
  const rootEntries = directoryCache[rootPath] ?? [];

  return (
    <aside
      data-editor-file-tree="true"
      className="flex h-full w-60 shrink-0 flex-col border-r-[length:var(--flint-hairline)] border-border bg-sidebar"
    >
      <div className="flex items-center justify-between gap-2 border-b-[length:var(--flint-hairline)] border-border px-2.5 py-2">
        <span className="truncate text-[11px] font-semibold uppercase tracking-wider text-text-muted" title={rootPath}>
          {rootName}
        </span>
        <Button variant="ghost" size="icon" onClick={onRefresh} title="刷新文件树" className="h-6 w-6">
          <RefreshCw className={cn('h-3.5 w-3.5', loadingDirs[rootPath] && 'animate-spin')} />
        </Button>
      </div>

      <div className="border-b-[length:var(--flint-hairline)] border-border px-2 py-1.5">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-text-muted" />
          <Input
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="过滤文件…"
            aria-label="过滤文件"
            className="h-7 pl-7 text-xs"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
        {rootEntries.length === 0 && !loadingDirs[rootPath] ? (
          <div className="px-2 py-6 text-center text-xs text-text-muted">目录为空</div>
        ) : (
          <TreeBranch
            dirPath={rootPath}
            depth={0}
            filterQuery={normalizedQuery}
            directoryCache={directoryCache}
            expandedDirs={expandedDirs}
            loadingDirs={loadingDirs}
            activeFilePath={activeFilePath}
            dirtyFiles={dirtyFiles}
            onToggleDir={onToggleDir}
            onSelectFile={onSelectFile}
          />
        )}
      </div>
    </aside>
  );
}
