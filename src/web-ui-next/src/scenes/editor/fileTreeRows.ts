import type { DirectoryEntryNode } from '@/daemon-sdk/types/workspace';

export interface FileTreeRow {
  id: string; parent: string; depth: number; entry?: DirectoryEntryNode;
  expanded?: boolean; message?: string;
}

/** One iterative visit per cached path; a search keeps matching ancestors
 * without recursively searching the same deep subtree for every row. */
export function fileTreeRows(root: string, cache: Record<string, DirectoryEntryNode[]>,
  expanded: Record<string, boolean>, loading: Record<string, boolean>, query: string): FileTreeRow[] {
  const rows: FileTreeRow[] = [], stack: FileTreeRow[] = [];
  const seen = new Set([root]);
  function push(dir: string, depth: number) {
    const list = cache[dir];
    if (!list?.length && (!query || loading[dir])) {
      stack.push({ id: 'notice:' + dir, parent: dir, depth, message: loading[dir] ? '加载中…' : list ? '目录为空' : '尚未读取目录' });
    }
    for (let i = (list?.length ?? 0) - 1; i >= 0; i--) {
      const entry = list![i]!;
      stack.push({ id: entry.path, parent: dir, depth, entry });
    }
  }
  push(root, 0);
  const keep = new Set<string>();
  while (stack.length) {
    const row = stack.pop()!;
    if (seen.has(row.id)) continue;
    seen.add(row.id); rows.push(row);
    if (row.entry?.isDirectory) {
      row.expanded = !!expanded[row.id] || !!query;
      if (row.expanded) push(row.id, row.depth + 1);
    }
    if (query && (row.entry ? row.entry.name.toLowerCase().includes(query) || row.id.toLowerCase().includes(query)
      : loading[row.parent])) keep.add(row.id);
  }
  if (!query) return rows;
  for (let i = rows.length - 1; i >= 0; i--) if (keep.has(rows[i]!.id)) keep.add(rows[i]!.parent);
  return rows.filter(row => keep.has(row.id));
}
