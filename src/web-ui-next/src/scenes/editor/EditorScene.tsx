import { FileCode2, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useEngineeringSceneStore } from '@/domains/stores/engineeringSceneStore';
import { Button, EmptyState, ErrorCard, cn } from '@/ui';
import { inferMonacoLanguage } from './adapters/monacoLazy';
import { EditorTabBar } from './EditorTabBar';
import { FileTreePanel } from './FileTreePanel';
import { MonacoEditorHost } from './MonacoEditorHost';
import type { EditorSceneProps } from './types';

export function EditorScene({
  workspaceId,
  workspacePath,
  onOpenPreview,
  className,
}: EditorSceneProps) {
  const [treeVisible, setTreeVisible] = useState(true);

  const {
    directoryCache,
    expandedDirs,
    loadingDirs,
    fileTreeError,
    openFiles,
    openFileOrder,
    activeFilePath,
    loadDirectory,
    toggleDirectory,
    openFile,
    setActiveFile,
    updateFileDraft,
    saveFile,
    closeFile,
    toggleFileDiffMode,
  } = useEngineeringSceneStore(
    useShallow(s => ({
      directoryCache: s.directoryCache,
      expandedDirs: s.expandedDirs,
      loadingDirs: s.loadingDirs,
      fileTreeError: s.fileTreeError,
      openFiles: s.openFiles,
      openFileOrder: s.openFileOrder,
      activeFilePath: s.activeFilePath,
      loadDirectory: s.loadDirectory,
      toggleDirectory: s.toggleDirectory,
      openFile: s.openFile,
      setActiveFile: s.setActiveFile,
      updateFileDraft: s.updateFileDraft,
      saveFile: s.saveFile,
      closeFile: s.closeFile,
      toggleFileDiffMode: s.toggleFileDiffMode,
    })),
  );

  useEffect(() => {
    if (!workspacePath) return;
    const controller = new AbortController();
    void loadDirectory(workspacePath, false, controller.signal);
    return () => controller.abort();
  }, [loadDirectory, workspacePath]);

  const dirtyFiles = useMemo(() => {
    const set = new Set<string>();
    for (const [path, file] of Object.entries(openFiles)) {
      if (file.dirty) set.add(path);
    }
    return set;
  }, [openFiles]);

  const activeFile = activeFilePath ? openFiles[activeFilePath] : undefined;

  const handleSelectFile = useCallback(
    (filePath: string) => {
      void openFile(filePath, workspacePath);
    },
    [openFile, workspacePath],
  );

  const handleSaveActive = useCallback(() => {
    if (activeFilePath) void saveFile(activeFilePath);
  }, [activeFilePath, saveFile]);

  const handleToggleDiff = useCallback(() => {
    if (activeFilePath) void toggleFileDiffMode(activeFilePath, workspacePath);
  }, [activeFilePath, toggleFileDiffMode, workspacePath]);

  const handlePreviewActive = useCallback(() => {
    if (!onOpenPreview || !activeFilePath) return;
    onOpenPreview({
      kind: 'file-preview',
      workspaceId: workspaceId ?? '',
      path: activeFilePath,
    });
  }, [activeFilePath, onOpenPreview, workspaceId]);

  if (!workspacePath) {
    return (
      <div
        data-scene="editor"
        className={cn('flex h-full w-full items-center justify-center bg-canvas p-6', className)}
      >
        <EmptyState
          icon={<FileCode2 className="h-6 w-6" />}
          title="尚未绑定工作区"
          description="请先在左侧选择或打开一个项目工作区，再浏览与编辑代码文件。"
          className="max-w-md"
        />
      </div>
    );
  }

  return (
    <div
      data-scene="editor"
      className={cn('flex h-full min-h-0 w-full bg-canvas text-text', className)}
    >
      {treeVisible ? (
        <FileTreePanel
          rootPath={workspacePath}
          directoryCache={directoryCache}
          expandedDirs={expandedDirs}
          loadingDirs={loadingDirs}
          activeFilePath={activeFilePath}
          dirtyFiles={dirtyFiles}
          onToggleDir={dir => void toggleDirectory(dir)}
          onSelectFile={handleSelectFile}
          onRefresh={() => void loadDirectory(workspacePath, true)}
        />
      ) : null}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex items-center border-b-[length:var(--flint-hairline)] border-border bg-surface">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setTreeVisible(v => !v)}
            title={treeVisible ? '隐藏文件树' : '显示文件树'}
            className="ml-1 h-7 w-7 shrink-0"
          >
            {treeVisible ? <PanelLeftClose className="h-3.5 w-3.5" /> : <PanelLeftOpen className="h-3.5 w-3.5" />}
          </Button>
          <div className="min-w-0 flex-1">
            <EditorTabBar
              openFileOrder={openFileOrder}
              openFiles={openFiles}
              activeFilePath={activeFilePath}
              onSelectTab={setActiveFile}
              onCloseTab={closeFile}
              onSaveActive={handleSaveActive}
              onToggleDiff={handleToggleDiff}
              onPreviewActive={onOpenPreview ? handlePreviewActive : undefined}
            />
          </div>
        </div>

        {fileTreeError ? (
          <div className="shrink-0 p-2">
            <ErrorCard title="文件树读取失败" detail={fileTreeError} />
          </div>
        ) : null}

        {activeFile?.error ? (
          <div className="shrink-0 p-2">
            <ErrorCard title={`文件异常: ${activeFile.name}`} detail={activeFile.error} />
          </div>
        ) : null}

        {activeFile ? (
          activeFile.loading ? (
            <div className="flex flex-1 items-center justify-center text-xs text-text-muted">
              正在读取 {activeFile.name}…
            </div>
          ) : (
            <MonacoEditorHost
              filePath={activeFile.path}
              value={activeFile.content}
              originalValue={activeFile.originalContent}
              diffMode={activeFile.diffMode}
              onChange={next => updateFileDraft(activeFile.path, next)}
              onSave={handleSaveActive}
            />
          )
        ) : (
          <div className="flex flex-1 items-center justify-center p-6">
            <EmptyState
              icon={<FileCode2 className="h-6 w-6" />}
              title="选择文件开始编辑"
              description="从左侧文件树打开任意代码文件，支持按需懒加载 Monaco、Diff 对比与 Ctrl+S 保存。"
              className="max-w-md"
            />
          </div>
        )}

        <footer className="flex h-6 shrink-0 items-center justify-between border-t-[length:var(--flint-hairline)] border-border bg-surface px-3 text-[11px] text-text-muted">
          <span className="truncate font-mono">{activeFile?.path ?? workspacePath}</span>
          <div className="flex shrink-0 items-center gap-3">
            {activeFile ? (
              <>
                <span>{inferMonacoLanguage(activeFile.path)}</span>
                <span>{activeFile.diffMode ? 'Diff 对比' : '编辑模式'}</span>
                <span className={activeFile.dirty ? 'text-accent' : 'text-success'}>
                  {activeFile.saving ? '保存中…' : activeFile.dirty ? '未保存' : '已保存'}
                </span>
              </>
            ) : null}
          </div>
        </footer>
      </div>
    </div>
  );
}

export default EditorScene;
