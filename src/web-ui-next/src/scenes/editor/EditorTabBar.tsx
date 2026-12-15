import { useRef, useState } from 'react';
import { LayoutList, MotionProvider } from '@/ui/motion';
import { documentKind } from '@/domains/contracts/documentRoute';
import { Eye, GitCompareArrows, Save, X } from 'lucide-react';
import type { OpenEditorFile } from '@/domains/stores/engineeringSceneStore';
import { Button, cn } from '@/ui';

export interface EditorTabBarProps {
  openFileOrder: readonly string[];
  openFiles: Readonly<Record<string, OpenEditorFile>>;
  activeFilePath: string | null;
  onSelectTab: (filePath: string, instanceId: number) => void;
  onCloseTab: (filePath: string, instanceId: number) => void;
  onSaveActive: () => void;
  onToggleDiff: () => void;
  onPreviewActive?: () => void;
}

export function EditorTabBar({
  openFileOrder,
  openFiles,
  activeFilePath,
  onSelectTab,
  onCloseTab,
  onSaveActive,
  onToggleDiff,
  onPreviewActive,
}: EditorTabBarProps) {
  const activeFile = activeFilePath ? openFiles[activeFilePath] : undefined;

  // The domain still owns every open/dirty/active file. This is presentation
  // order only, scoped to live instance IDs (a reopened path is a new tab).
  const [order, setOrder] = useState<readonly number[]>([]);
  const dragged = useRef<number | null>(null);
  const files = openFileOrder.flatMap(path => openFiles[path] ? [openFiles[path]!] : []);
  const names = new Map<string, number>();
  for (const file of files) names.set(file.name, (names.get(file.name) ?? 0) + 1);
  const rank = new Map(order.map((id, i) => [id, i]));
  if (order.length) files.sort((a, b) => (rank.get(a.instanceId) ?? Infinity) - (rank.get(b.instanceId) ?? Infinity));
  function reorder(from: number, to: number) {
    const ids = files.map(f => f.instanceId), start = ids.indexOf(from), end = ids.indexOf(to);
    if (start < 0 || end < 0 || start === end) return;
    ids.splice(start, 1); ids.splice(end, 0, from); setOrder(ids);
  }
  return (
    <div
      data-editor-tabbar="true"
      className="flex h-9 shrink-0 items-center justify-between gap-2 border-b-[length:var(--flint-hairline)] border-border bg-surface px-2"
    >
      <MotionProvider features="max"><LayoutList items={files} getKey={tab => tab.instanceId}
        aria-label="打开的文件" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto" itemClassName="shrink-0"
        renderItem={(tab, index) => {
          const filePath = tab.path;
          const isActive = filePath === activeFilePath;
          const duplicate = (names.get(tab.name) ?? 0) > 1;
          const label = duplicate ? filePath : tab.name;
          const parent = duplicate ? filePath.split(/[\\/]/).at(-2) : null;
          return (
            <div
              key={tab.instanceId}
              data-editor-tab={filePath}
              onDragOver={e => { if (dragged.current !== null) e.preventDefault(); }}
              onDrop={e => {
                if (dragged.current !== null) { e.preventDefault(); reorder(dragged.current, tab.instanceId); }
                dragged.current = null;
              }}
              className={cn(
                'group flex h-7 max-w-[190px] shrink-0 items-center gap-1.5 rounded-md border-[length:var(--flint-hairline)] px-2 text-xs transition-colors',
                isActive
                  ? 'border-control-edge bg-canvas text-text font-medium shadow-control'
                  : 'border-transparent bg-transparent text-text-muted hover:bg-hover-wash hover:text-text',
              )}
            >
              <button
                type="button"
                aria-pressed={isActive} aria-label={label} aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight" draggable
                onDragStart={e => {
                  dragged.current = tab.instanceId;
                  e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('application/x-flint-editor-tab', String(tab.instanceId));
                }}
                onDragEnd={() => { dragged.current = null; }}
                onKeyDown={e => {
                  if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || e.nativeEvent.isComposing) return;
                  e.preventDefault();
                  const neighbor = files[index + (e.key === 'ArrowLeft' ? -1 : 1)];
                  if (neighbor) reorder(tab.instanceId, neighbor.instanceId);
                }}
                onClick={() => onSelectTab(filePath, tab.instanceId)}
                className="flint-focus-inset flex min-h-6 min-w-0 flex-1 items-center gap-1.5 truncate text-left cursor-pointer"
                title={filePath}
              >
                <span className="truncate">{tab.name}{parent && <span className="text-text-muted"> · {parent}</span>}</span>
                {tab.dirty ? (
                  <span
                    data-dirty-indicator="true"
                    aria-label="未保存更改"
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent"
                  />
                ) : null}
              </button>
              <button
                type="button"
                aria-label={`关闭 ${label}`}
                onClick={() => onCloseTab(filePath, tab.instanceId)}
                className="flint-focus-inset grid size-6 shrink-0 place-items-center rounded text-text-muted hover:bg-surface-elevated hover:text-text hover:opacity-100 cursor-pointer"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          );
        }} /></MotionProvider>

      {activeFile ? (
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant={activeFile.diffMode ? 'secondary' : 'ghost'}
            size="sm"
            disabled={!activeFile.loaded || !['code','html'].includes(documentKind(activeFile.path))}
            onClick={onToggleDiff}
            className="h-6 px-2 text-meta"
            title="切换代码编辑 / Diff 对比"
          >
            <GitCompareArrows className="h-3.5 w-3.5" />
            <span>{activeFile.diffMode ? '退出 Diff' : 'Diff'}</span>
          </Button>
          {onPreviewActive ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={onPreviewActive}
              className="h-6 px-2 text-meta"
              title="在右侧预览槽位打开"
            >
              <Eye className="h-3.5 w-3.5" />
              <span>预览</span>
            </Button>
          ) : null}
          <Button
            variant={activeFile.dirty ? 'primary' : 'ghost'}
            size="sm"
            disabled={!activeFile.loaded || !activeFile.dirty || activeFile.saving}
            onClick={onSaveActive}
            className="h-6 px-2 text-meta"
            title="保存文件 (Ctrl+S)"
          >
            <Save className="h-3.5 w-3.5" />
            <span>{activeFile.saving ? '保存中…' : '保存'}</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
