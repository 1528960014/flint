import type { WorkbenchFiles } from '../contracts/fileExecution';
import { binaryDocument, documentKind } from '../contracts/documentRoute';
import { tabParticipants, retireTab } from './documentBindings';
import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import { daemonSdk } from '@/daemon-sdk';
import { bindEditorDrafts, requestDraftGuard, type EditorDraftPort, type EditorScope } from '@/domains/draftGuard';
import type { DirectoryEntryNode, TerminalSessionSummary, TerminalShellInfo } from '@/daemon-sdk';
import {
  errMsg,
  fileInWorkspace,
  fileNameOf,
  isFileConflictError,
  relPath,
  sha256Text,
  type NormalizedTerminalEvent,
  type OpenEditorFile,
  type RepoGitState,
  type SelectedGitChange,
} from './engineeringSceneHelpers';
import { createDirectorySlice, type DirectorySliceActions, type DirectorySliceState } from './engineeringDirectorySlice';
import { createGitTerminalSlice, subscribeTerminalEventsToStore, type GitTerminalActions, type GitTerminalState } from './engineeringGitTerminalSlice';

export type { NormalizedTerminalEvent, OpenEditorFile, RepoGitState, SelectedGitChange };

export interface EngineeringSceneStoreState extends DirectorySliceState, DirectorySliceActions, GitTerminalState, GitTerminalActions {
  openFiles: Record<string, OpenEditorFile>;
  openFileOrder: string[];
  activeFilePath: string | null;
  openFile: (filePath: string, workspacePath?: string | null, signal?: AbortSignal, workspaceId?: string | null, owner?: WorkbenchFiles) => Promise<void>;
  setActiveFile: (filePath: string | null, instanceId?: number) => void;
  updateFileDraft: (filePath: string, content: string, instanceId?: number) => void;
  saveFile: (filePath: string, instanceId?: number, forceOverwrite?: boolean) => Promise<boolean>;
  resolveFileConflict: (filePath: string, choice: 'overwrite' | 'reload' | 'cancel', instanceId?: number) => Promise<boolean>;
  closeFile: (filePath: string, instanceId?: number) => Promise<boolean>;
  toggleFileDiffMode: (filePath: string, repoPath?: string | null, instanceId?: number) => Promise<void>;
  reset: () => void;
}

const INITIAL_DATA = {
  editorSuspended: false,
  directoryOwner: null as string | null,
  directoryCache: {} as Record<string, DirectoryEntryNode[]>,
  expandedDirs: {} as Record<string, boolean>,
  loadingDirs: {} as Record<string, boolean>,
  fileTreeError: null as string | null,
  openFiles: {} as Record<string, OpenEditorFile>,
  openFileOrder: [] as string[],
  activeFilePath: null as string | null,
  gitByRepo: {} as Record<string, RepoGitState>,
  terminalWorkspaceId: null as string | null,
  terminalsById: {} as Record<string, TerminalSessionSummary>,
  terminalOrder: [] as string[],
  activeTerminalId: null as string | null,
  terminalShells: [] as TerminalShellInfo[],
  terminalLoading: false,
  terminalError: null as string | null,
};

let editorPort!: EditorDraftPort;

export const useEngineeringSceneStore = create<EngineeringSceneStoreState>()(
  subscribeWithSelector((set, get) => {
    let nextFileId = 0;
    let detachedScope: EditorScope | null = null;
    const writes = new Map<number, Promise<boolean>>();
    const diffRequests = new Map<number, symbol>();
    const { actions: dirActions, clearDirectories } = createDirectorySlice<EngineeringSceneStoreState>(set, get);
    const { actions: gitTerminal, resetSlice } = createGitTerminalSlice<EngineeringSceneStoreState>(set, get);
    const live = (file: OpenEditorFile) => {
      const current = get().openFiles[file.path];
      return current?.instanceId === file.instanceId ? current : undefined;
    };
    const patchFile = (file: OpenEditorFile, patch: Partial<OpenEditorFile>) => {
      const current = live(file);
      if (current) set(s => ({ openFiles: { ...s.openFiles, [file.path]: { ...current, ...patch } } }));
    };
    const removeFiles = (paths: Set<string>) => {
      const { openFileOrder, activeFilePath, openFiles } = get();
      const order = openFileOrder.filter(path => !paths.has(path));
      const files = { ...openFiles };
      for (const path of paths) {
        const file = files[path];
        if (file) { diffRequests.delete(file.instanceId); retireTab(file.instanceId); }
        delete files[path];
      }
      return {
        openFiles: files, openFileOrder: order,
        activeFilePath: activeFilePath && paths.has(activeFilePath) ? (order.at(-1) ?? null) : activeFilePath,
      };
    };

    editorPort = {
      files: () => get().openFiles,
      save: path => get().saveFile(path),
      pendingWrite: path => {
        const file = get().openFiles[path];
        return file ? writes.get(file.instanceId) ?? (file.saving ? tabParticipants.get(file.instanceId)?.save() : undefined) : undefined;
      },
      discard(paths) {
        for (const path of paths) {
          const id = get().openFiles[path]?.instanceId;
          if (id !== undefined) tabParticipants.get(id)?.discard();
        }
        const files = { ...get().openFiles };
        for (const path of paths) {
          const file = files[path];
          if (file?.dirty) files[path] = { ...file, content: file.savedContent, dirty: false, error: null, conflict: undefined, revision: file.revision + 1 };
        }
        set({ openFiles: files });
      },
      detach(scope, leavingActive) {
        const before = get();
        const affected = Object.values(before.openFiles).filter(scope);
        if (detachedScope || affected.some(f => f.dirty || f.saving)) return null;
        const removed = new Set(affected.map(f => f.path));
        const lease: EditorScope = file => scope(file) || removed.has(file.path);
        detachedScope = lease;
        if (leavingActive) clearDirectories();
        const remaining = removeFiles(removed);
        if (leavingActive || removed.size) set({
          ...remaining, editorSuspended: leavingActive,
          ...(leavingActive && { directoryCache: {}, expandedDirs: {}, loadingDirs: {}, fileTreeError: null }),
        });
        return committed => {
          if (detachedScope !== lease) return;
          detachedScope = null;
          if (committed) { if (leavingActive) set({ editorSuspended: false }); return; }
          if (!removed.size && !leavingActive) return;
          const latest = get();
          const restored = { ...latest.openFiles };
          for (const file of affected) restored[file.path] = { ...file, instanceId: ++nextFileId, loading: false };
          const order = before.openFileOrder.filter(path => restored[path]);
          const active = latest.activeFilePath === remaining.activeFilePath ? before.activeFilePath : latest.activeFilePath;
          set({
            editorSuspended: false, openFiles: restored,
            openFileOrder: [...order, ...latest.openFileOrder.filter(path => !order.includes(path))],
            activeFilePath: active && restored[active] ? active : latest.activeFilePath,
            ...(leavingActive && { directoryCache: before.directoryCache, expandedDirs: before.expandedDirs, fileTreeError: before.fileTreeError }),
          });
        };
      },
    };

    return {
      ...INITIAL_DATA,
      ...dirActions,
      ...gitTerminal,

      async openFile(filePath, workspacePath, signal, workspaceId, owner) {
        if (!filePath || signal?.aborted || get().editorSuspended) return;
        if (detachedScope?.({ path: filePath, workspaceId: workspaceId ?? null, workspacePath: workspacePath ?? null })) return;
        const existing = get().openFiles[filePath];
        try { owner?.assertCurrent(); } catch (e) { set({ fileTreeError: errMsg(e) }); return; }
        const sameOwner = existing?.owner?.key === owner?.key &&
          ((!workspacePath && !workspaceId) || (existing && fileInWorkspace(existing, workspaceId, workspacePath)));
        if (existing && sameOwner && (existing.loaded || existing.loading || existing.dirty || existing.saving)) {
          set({ activeFilePath: filePath });
          return;
        }
        if (existing && (existing.dirty || existing.saving)) {
          set({ fileTreeError: 'A different workspace still owns an unsaved draft at this path.' });
          return;
        }
        if (existing) retireTab(existing.instanceId);
        const file: OpenEditorFile = {
          owner, path: filePath, name: fileNameOf(filePath), instanceId: ++nextFileId, revision: 0,
          workspacePath: workspacePath ?? null, workspaceId: workspaceId ?? null,
          content: '', savedContent: '', loaded: false, dirty: false, loading: true,
          saving: false, error: null, diffMode: false, originalContent: null,
        };
        set(s => ({
          activeFilePath: filePath,
          openFileOrder: existing ? s.openFileOrder : [...s.openFileOrder, filePath],
          openFiles: { ...s.openFiles, [filePath]: file },
        }));
        if (binaryDocument(documentKind(filePath))) { patchFile(file, { loading: false, loaded: true }); return; }
        const abort = () => patchFile(file, { loading: false });
        signal?.addEventListener('abort', abort, { once: true });
        try {
          const options = workspacePath || workspaceId ? { workspacePath: workspacePath ?? undefined, workspaceId: workspaceId ?? undefined } : undefined;
          const result = await daemonSdk.workspace.readFileContent(filePath, options, signal);
          if (signal?.aborted) return;
          owner?.assertCurrent();
          if (result.truncated || typeof result.content !== 'string') throw new Error('Incomplete file content; editing is disabled.');
          const savedHash = await sha256Text(result.content);
          if (signal?.aborted) return;
          patchFile(file, { content: result.content, savedContent: result.content, savedHash, loaded: true, loading: false });
        } catch (err) {
          if (!signal?.aborted) patchFile(file, { loading: false, error: errMsg(err) });
        } finally {
          signal?.removeEventListener('abort', abort);
          if (signal?.aborted) abort();
        }
      },

      setActiveFile(filePath, instanceId) {
        if (filePath && instanceId !== undefined && get().openFiles[filePath]?.instanceId !== instanceId) return;
        if (!get().editorSuspended && (!filePath || get().openFiles[filePath])) set({ activeFilePath: filePath });
      },

      updateFileDraft(filePath, content, instanceId) {
        const file = get().openFiles[filePath];
        if (!file?.loaded || binaryDocument(documentKind(filePath)) || (instanceId !== undefined && instanceId !== file.instanceId) || content === file.content) return;
        patchFile(file, { content, dirty: content !== file.savedContent, error: null, revision: file.revision + 1 });
      },

      async saveFile(filePath, instanceId, forceOverwrite = false) {
        const file = get().openFiles[filePath];
        if (!file?.loaded || (instanceId !== undefined && instanceId !== file.instanceId)) return false;
        const participant = tabParticipants.get(file.instanceId);
        if (participant) return participant.save();
        if (binaryDocument(documentKind(filePath))) return false;
        const pending = writes.get(file.instanceId);
        if (pending) {
          if (!await pending || live(file)?.revision !== file.revision) return false;
          return get().saveFile(filePath, file.instanceId, forceOverwrite);
        }
        if (!file.dirty) return true;
        const write = Promise.resolve().then(async () => {
          try {
            if (!live(file)) return false;
            file.owner?.assertCurrent();
            const expectedHash = forceOverwrite ? undefined : (file.savedHash ?? await sha256Text(file.savedContent));
            await daemonSdk.workspace.writeFileContent(filePath, file.content, {
              workspaceId: file.workspaceId ?? undefined,
              workspacePath: file.workspacePath ?? undefined,
              ...(expectedHash !== undefined ? { expectedHash } : {}),
            });
            file.owner?.assertCurrent();
            const latest = live(file);
            if (!latest) return false;
            const nextHash = await sha256Text(file.content);
            patchFile(file, { savedContent: file.content, savedHash: nextHash, conflict: undefined, dirty: latest.content !== file.content, saving: false, error: null });
            return true;
          } catch (err) {
            if (isFileConflictError(err)) {
              const scope = file.workspacePath || file.workspaceId
                ? { workspacePath: file.workspacePath ?? undefined, workspaceId: file.workspaceId ?? undefined }
                : undefined;
              const disk = await daemonSdk.workspace.readFileContent(filePath, scope).catch(() => null);
              const diskContent = disk?.content ?? file.savedContent;
              const diskHash = await sha256Text(diskContent);
              patchFile(file, { saving: false, conflict: { diskContent, diskHash }, error: errMsg(err) });
              return false;
            }
            patchFile(file, { saving: false, error: errMsg(err) });
            return false;
          } finally {
            writes.delete(file.instanceId);
          }
        });
        writes.set(file.instanceId, write);
        patchFile(file, { saving: true, error: null });
        return await write && live(file)?.revision === file.revision && !live(file)?.dirty;
      },

      async resolveFileConflict(filePath, choice, instanceId) {
        const file = get().openFiles[filePath];
        if (!file?.conflict || (instanceId !== undefined && instanceId !== file.instanceId)) return false;
        if (choice === 'cancel') { patchFile(file, { conflict: undefined }); return false; }
        if (choice === 'reload') {
          const { diskContent, diskHash } = file.conflict;
          patchFile(file, {
            content: diskContent, savedContent: diskContent, savedHash: diskHash,
            dirty: false, conflict: undefined, error: null, revision: file.revision + 1,
          });
          return true;
        }
        patchFile(file, { savedHash: file.conflict.diskHash, conflict: undefined });
        return get().saveFile(filePath, file.instanceId, false);
      },

      async closeFile(filePath, instanceId) {
        const file = get().openFiles[filePath];
        if (!file || (instanceId !== undefined && file.instanceId !== instanceId) || get().editorSuspended) return false;
        if (!await requestDraftGuard([filePath])) return false;
        const current = live(file);
        if (!current || current.dirty || current.saving || get().editorSuspended) return false;
        set(removeFiles(new Set([filePath])));
        return true;
      },

      async toggleFileDiffMode(filePath, repoPath, instanceId) {
        const file = get().openFiles[filePath];
        if (!file?.loaded || (instanceId !== undefined && instanceId !== file.instanceId)) return;
        if (file.diffMode) { diffRequests.delete(file.instanceId); return patchFile(file, { diffMode: false }); }
        patchFile(file, { diffMode: true, originalContent: file.savedContent });
        if (!repoPath) return;
        const token = Symbol();
        diffRequests.set(file.instanceId, token);
        try {
          const originalContent = await daemonSdk.git.getFileContent(repoPath, relPath(filePath, repoPath), 'HEAD');
          if (diffRequests.get(file.instanceId) === token && live(file)?.diffMode) patchFile(file, { originalContent });
        } catch {
          // Non-repository/new files already show the saved baseline.
        } finally {
          if (diffRequests.get(file.instanceId) === token) diffRequests.delete(file.instanceId);
        }
      },

      reset() {
        for (const file of Object.values(get().openFiles)) retireTab(file.instanceId);
        resetSlice();
        clearDirectories();
        diffRequests.clear();
        set({ ...INITIAL_DATA });
      },
    };
  }),
);

export function reportTerminalError(err: unknown) {
  useEngineeringSceneStore.setState({ terminalError: errMsg(err) });
}

bindEditorDrafts(editorPort);

export function subscribeEngineeringTerminalEvents(listener: (event: NormalizedTerminalEvent) => void): () => void {
  return subscribeTerminalEventsToStore<EngineeringSceneStoreState>(useEngineeringSceneStore.setState, listener);
}
