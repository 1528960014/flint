import { Eye, GitCompareArrows, Save, X } from 'lucide-react';
import type { OpenEditorFile } from '@/domains/stores/engineeringSceneStore';
import { Button, cn } from '@/ui';

export interface EditorTabBarProps {
  openFileOrder: readonly string[];
  openFiles: Readonly<Record<string, OpenEditorFile>>;
  activeFilePath: string | null;
  onSelectTab: (filePath: string) => void;
  onCloseTab: (filePath: string) => void;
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

  return (
    <div
      data-editor-tabbar="true"
      className="flex h-9 shrink-0 items-center justify-between gap-2 border-b-[length:var(--flint-hairline)] border-border bg-surface px-2"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {openFileOrder.map(filePath => {
          const tab = openFiles[filePath];
          if (!tab) return null;
          const isActive = filePath === activeFilePath;
          return (
            <div
              key={filePath}
              data-editor-tab={filePath}
              className={cn(
                'group flex h-7 max-w-[190px] shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors',
                isActive
                  ? 'border-border-strong bg-canvas text-text font-medium'
                  : 'border-transparent bg-transparent text-text-muted hover:bg-surface-elevated hover:text-text',
              )}
            >
              <button
                type="button"
                onClick={() => onSelectTab(filePath)}
                className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-left cursor-pointer"
                title={filePath}
              >
                <span className="truncate">{tab.name}</span>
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
                aria-label={`关闭 ${tab.name}`}
                onClick={() => onCloseTab(filePath)}
                className="rounded p-0.5 text-text-muted opacity-70 hover:bg-surface-elevated hover:text-text hover:opacity-100 cursor-pointer"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          );
        })}
      </div>

      {activeFile ? (
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant={activeFile.diffMode ? 'secondary' : 'ghost'}
            size="sm"
            onClick={onToggleDiff}
            className="h-6 px-2 text-[11px]"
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
              className="h-6 px-2 text-[11px]"
              title="在右侧预览槽位打开"
            >
              <Eye className="h-3.5 w-3.5" />
              <span>预览</span>
            </Button>
          ) : null}
          <Button
            variant={activeFile.dirty ? 'primary' : 'ghost'}
            size="sm"
            disabled={!activeFile.dirty || activeFile.saving}
            onClick={onSaveActive}
            className="h-6 px-2 text-[11px]"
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
