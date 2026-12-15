import { Suspense } from 'react';
import { useWorkbenchFiles } from '@/domains/parity-extras/workbenchFiles';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { documentKind } from '@/domains/contracts/documentRoute';
import { useSceneSlots } from '@/domains/contracts/sceneSlots';
import { FileCode2, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { fileInWorkspace } from '@/domains/stores/engineeringSceneHelpers';
import { useEngineeringSceneStore } from '@/domains/stores/engineeringSceneStore';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  Button,
  EmptyState,
  ErrorCard,
  cn,
} from '@/ui';
import { inferMonacoLanguage } from './adapters/monacoLazy';
import { EditorTabBar } from './EditorTabBar';
import { FileTreePanel } from './FileTreePanel';
import { MonacoEditorHost } from './MonacoEditorHost';
import type { EditorSceneProps } from './types';

export function EditorScene({
  sessionId,
  workspaceId,
  workspacePath,
  workspaceKind,
  onOpenPreview,
  className,
}: EditorSceneProps) {
  const { document: DocumentView } = useSceneSlots();
  const [treeVisible, setTreeVisible] = useState(true);
  const scope = useMemo(() => ({ workspaceId: workspaceId ?? undefined, workspacePath: workspacePath ?? undefined }), [workspaceId, workspacePath]);

  const workspace = useWorkspaceStore(selectActiveWorkspace);
  const binding = useWorkbenchFiles(workspace, workspaceId, workspacePath);
  const { owner } = binding;
  const {
    editorSuspended, directoryOwner,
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
    resolveFileConflict,
    closeFile,
    toggleFileDiffMode,
  } = useEngineeringSceneStore(
    useShallow(s => ({
      editorSuspended: s.editorSuspended, directoryOwner: s.directoryOwner,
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
      resolveFileConflict: s.resolveFileConflict,
      closeFile: s.closeFile,
      toggleFileDiffMode: s.toggleFileDiffMode,
    })),
  );

  useEffect(() => {
    if (!workspacePath || editorSuspended || !owner) return;
    const controller = new AbortController();
    void loadDirectory(workspacePath, false, controller.signal, scope, owner);
    return () => controller.abort();
  }, [loadDirectory, workspacePath, scope, editorSuspended, owner]);

  const ownedPaths = useMemo(() => openFileOrder.filter(path =>
    openFiles[path] && fileInWorkspace(openFiles[path], workspaceId, workspacePath)),
  [openFileOrder, openFiles, workspaceId, workspacePath]);
  const viewStates = useRef(new Map<number, unknown>());
  useEffect(() => {
    const live = new Set(ownedPaths.map(path => openFiles[path]!.instanceId));
    for (const id of viewStates.current.keys()) if (!live.has(id)) viewStates.current.delete(id);
  }, [ownedPaths, openFiles]);
  const dirtyFiles = useMemo(() => new Set(ownedPaths.filter(path => openFiles[path]?.dirty)), [ownedPaths, openFiles]);
  const activeFile = activeFilePath && ownedPaths.includes(activeFilePath) ? openFiles[activeFilePath] : undefined;

  const handleSelectFile = useCallback(
    (filePath: string) => {
      if (owner) void openFile(filePath, workspacePath, undefined, workspaceId, owner);
    },
    [openFile, workspacePath, workspaceId, owner],
  );

  const selectTab = (path: string, instanceId: number) => {
    const file = useEngineeringSceneStore.getState().openFiles[path];
    if (file?.instanceId !== instanceId) return;
    if (!file.loaded && !file.loading) handleSelectFile(path);
    else setActiveFile(path, instanceId);
  };

  const handleSaveActive = useCallback(() => {
    if (activeFile?.loaded) void saveFile(activeFile.path, activeFile.instanceId);
  }, [activeFile, saveFile]);

  const handleToggleDiff = useCallback(() => {
    if (activeFile?.loaded) void toggleFileDiffMode(activeFile.path, workspaceKind === 'remote' ? null : workspacePath, activeFile.instanceId);
  }, [activeFile, toggleFileDiffMode, workspacePath, workspaceKind]);

  const handlePreviewActive = useCallback(() => {
    if (!onOpenPreview || !activeFile) return;
    onOpenPreview({
      kind: 'file-preview',
      workspaceId: workspaceId ?? '',
      path: activeFile.path,
    });
  }, [activeFile, onOpenPreview, workspaceId]);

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

  if (!owner) return <div data-scene="editor"><ErrorCard title="文件服务不可用" detail={binding.error} /></div>;

  return (
    <div
      data-scene="editor"
      className={cn('flex h-full min-h-0 w-full bg-canvas text-text', className)}
    >
      {treeVisible ? (
        <FileTreePanel
          rootPath={workspacePath}
          directoryCache={directoryOwner === owner.key ? directoryCache : {}}
          expandedDirs={expandedDirs}
          loadingDirs={loadingDirs}
          activeFilePath={activeFile?.path ?? null}
          dirtyFiles={dirtyFiles}
          onToggleDir={dir => void toggleDirectory(dir, scope, owner)}
          onSelectFile={handleSelectFile}
          onRefresh={() => void loadDirectory(workspacePath, true, undefined, scope, owner)}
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
              openFileOrder={ownedPaths}
              openFiles={openFiles}
              activeFilePath={activeFile?.path ?? null}
              onSelectTab={selectTab}
              onCloseTab={closeFile}
              onSaveActive={handleSaveActive}
              onToggleDiff={handleToggleDiff}
              onPreviewActive={onOpenPreview ? handlePreviewActive : undefined}
            />
          </div>
        </div>

        {fileTreeError ? (
          <div className="shrink-0 p-2">
            <ErrorCard title="文件树读取失败" detail={fileTreeError} action={<Button size="sm"
              onClick={() => void loadDirectory(workspacePath, true, undefined, scope, owner)}>刷新文件树</Button>} />
          </div>
        ) : null}

        {activeFile?.error ? (
          <div className="shrink-0 p-2">
            <ErrorCard title={`文件异常: ${activeFile.name}`} detail={activeFile.error}
              action={!activeFile.loaded ? <Button size="sm" onClick={() => handleSelectFile(activeFile.path)}>重读文件</Button> : undefined} />
          </div>
        ) : null}

        {activeFile ? (
          activeFile.loading ? (
            <div role="status" className="flex flex-1 items-center justify-center text-xs text-text-muted">
              正在读取 {activeFile.name}…
            </div>
          ) : activeFile.loaded && DocumentView && !['code', 'html'].includes(documentKind(activeFile.path)) ? (
            <Suspense fallback={<p role="status">正在打开文档…</p>}>
              <DocumentView key={activeFile.instanceId} file={activeFile} sessionId={sessionId} />
            </Suspense>
          ) : activeFile.loaded ? (
            <MonacoEditorHost
              key={activeFile.instanceId}
              instanceId={activeFile.instanceId} viewStates={viewStates.current}
              filePath={activeFile.path}
              value={activeFile.content}
              originalValue={activeFile.originalContent}
              diffMode={activeFile.diffMode}
              onChange={next => updateFileDraft(activeFile.path, next, activeFile.instanceId)}
              onSave={handleSaveActive}
            />
          ) : null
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

        <footer className="flex h-6 shrink-0 items-center justify-between border-t-[length:var(--flint-hairline)] border-border bg-surface px-3 text-meta text-text-muted">
          <span className="truncate font-mono">{activeFile?.path ?? workspacePath}</span>
          <div className="flex shrink-0 items-center gap-3">
            {activeFile?.loaded ? (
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

      <AlertDialog
        open={Boolean(activeFile?.conflict)}
        busy={Boolean(activeFile?.saving)}
        onOpenChange={open => {
          if (!open && activeFile?.conflict) {
            void resolveFileConflict(activeFile.path, 'cancel', activeFile.instanceId);
          }
        }}
      >
        <AlertDialogContent className="max-w-md space-y-3 p-5">
          <AlertDialogTitle>文件已被外部修改</AlertDialogTitle>
          <AlertDialogDescription>
            <span className="font-mono text-text">{activeFile?.name}</span> 在磁盘上的内容已发生变化。请选择如何处理当前未保存草稿（取消将保留你的编辑）。
          </AlertDialogDescription>
          <div className="flex flex-wrap justify-end gap-2">
            <AlertDialogCancel>取消</AlertDialogCancel>
            <Button
              size="sm"
              variant="secondary"
              disabled={!activeFile || activeFile.saving}
              onClick={() => {
                if (activeFile) void resolveFileConflict(activeFile.path, 'reload', activeFile.instanceId);
              }}
            >
              从磁盘重载
            </Button>
            <AlertDialogAction
              size="sm"
              variant="danger"
              disabled={!activeFile || activeFile.saving}
              onConfirm={async () => {
                if (activeFile) await resolveFileConflict(activeFile.path, 'overwrite', activeFile.instanceId);
              }}
            >
              覆盖保存
            </AlertDialogAction>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export default EditorScene;
