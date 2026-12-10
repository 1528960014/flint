import type { WorkbenchFiles } from '../contracts/fileExecution';
import { binaryDocument, documentKind } from '../contracts/documentRoute';
import { tabParticipants, retireTab } from './documentBindings';
import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import { daemonEventStream, daemonSdk } from '@/daemon-sdk';
import { bindEditorDrafts, requestDraftGuard, type EditorDraftPort, type EditorScope } from '@/domains/draftGuard';
import type {
  CreateTerminalRequest,
  DirectoryEntryNode,
  GitBranchInfo,
  GitWorktreeInfo,
  TerminalHistoryPage,
  TerminalSessionSummary,
  TerminalShellInfo,
  WorkspaceFileScope,
} from '@/daemon-sdk';
import {
  EMPTY_REPO,
  errMsg,
  fileInWorkspace,
  fileNameOf,
  parseTerminalEvent,
  relPath,
  sortDirectoryEntries,
  type NormalizedTerminalEvent,
  type OpenEditorFile,
  type RepoGitState,
  type SelectedGitChange,
} from './engineeringSceneHelpers';

export type { NormalizedTerminalEvent, OpenEditorFile, RepoGitState, SelectedGitChange };

export interface EngineeringSceneStoreState {
  editorSuspended: boolean;
  directoryOwner: string | null;
  directoryCache: Record<string, DirectoryEntryNode[]>;
  expandedDirs: Record<string, boolean>;
  loadingDirs: Record<string, boolean>;
  fileTreeError: string | null;
  openFiles: Record<string, OpenEditorFile>;
  openFileOrder: string[];
  activeFilePath: string | null;
  gitByRepo: Record<string, RepoGitState>;
  terminalWorkspaceId: string | null;
  terminalsById: Record<string, TerminalSessionSummary>;
  terminalOrder: string[];
  activeTerminalId: string | null;
  terminalShells: TerminalShellInfo[];
  terminalLoading: boolean;
  terminalError: string | null;
  loadDirectory: (dirPath: string, force?: boolean, signal?: AbortSignal, scope?: WorkspaceFileScope, owner?: WorkbenchFiles) => Promise<DirectoryEntryNode[]>;
  toggleDirectory: (dirPath: string, scope?: WorkspaceFileScope, owner?: WorkbenchFiles) => Promise<void>;
  openFile: (filePath: string, workspacePath?: string | null, signal?: AbortSignal, workspaceId?: string | null, owner?: WorkbenchFiles) => Promise<void>;
  setActiveFile: (filePath: string | null, instanceId?: number) => void;
  updateFileDraft: (filePath: string, content: string, instanceId?: number) => void;
  saveFile: (filePath: string, instanceId?: number) => Promise<boolean>;
  closeFile: (filePath: string, instanceId?: number) => Promise<boolean>;
  toggleFileDiffMode: (filePath: string, repoPath?: string | null, instanceId?: number) => Promise<void>;
  refreshGit: (repoPath: string, signal?: AbortSignal) => Promise<void>;
  selectGitFile: (repoPath: string, file: SelectedGitChange | null, signal?: AbortSignal) => Promise<void>;
  stageFiles: (repoPath: string, files: string[]) => Promise<void>;
  unstageFiles: (repoPath: string, files: string[]) => Promise<void>;
  commitChanges: (repoPath: string, message: string) => Promise<void>;
  checkoutBranch: (repoPath: string, branchName: string) => Promise<void>;
  createBranch: (repoPath: string, branchName: string, startPoint?: string) => Promise<void>;
  addWorktree: (repoPath: string, branch: string, createBranch?: boolean) => Promise<GitWorktreeInfo>;
  removeWorktree: (repoPath: string, worktreePath: string, force?: boolean) => Promise<void>;
  loadTerminals: (workspaceId?: string | null, signal?: AbortSignal) => Promise<void>;
  createTerminal: (request: CreateTerminalRequest) => Promise<TerminalSessionSummary>;
  setActiveTerminal: (terminalId: string | null) => void;
  writeTerminal: (terminalId: string, data: string) => Promise<void>;
  resizeTerminal: (terminalId: string, cols: number, rows: number) => Promise<void>;
  closeTerminal: (terminalId: string) => Promise<void>;
  interruptTerminal: (terminalId: string) => Promise<void>;
  getTerminalHistoryPage: (id: string, after?: number, signal?: AbortSignal) => Promise<TerminalHistoryPage>;
  getTerminalHistory: (terminalId: string) => Promise<string>;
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
    let terminalRead = 0;
    let detachedScope: EditorScope | null = null;
    const writes = new Map<number, Promise<boolean>>();
    const directories = new Map<string, symbol>();
    const diffRequests = new Map<number, symbol>();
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
        openFiles: files,
        openFileOrder: order,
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
          if (file?.dirty) files[path] = { ...file, content: file.savedContent, dirty: false, error: null, revision: file.revision + 1 };
        }
        set({ openFiles: files });
      },
      detach(scope, leavingActive) {
        const before = get();
        const affected = Object.values(before.openFiles).filter(scope);
        if (detachedScope || affected.some(f => f.dirty || f.saving)) return null;
        const removed = new Set(affected.map(f => f.path));
        // Keep just the departing owner (and its detached tab slots) reserved.
        // Closing a background workspace must not freeze the active editor.
        const lease: EditorScope = file => scope(file) || removed.has(file.path);
        detachedScope = lease;
        if (leavingActive) directories.clear();
        const remaining = removeFiles(removed);
        if (leavingActive || removed.size) set({
          ...remaining,
          editorSuspended: leavingActive,
          ...(leavingActive && { directoryCache: {}, expandedDirs: {}, loadingDirs: {}, fileTreeError: null }),
        });
        return committed => {
          if (detachedScope !== lease) return;
          detachedScope = null;
          if (committed) {
            if (leavingActive) set({ editorSuspended: false });
            return;
          }
          if (!removed.size && !leavingActive) return;
          const latest = get();
          const restored = { ...latest.openFiles };
          for (const file of affected) {
            // A restored tab is a new incarnation, never a target of the old read.
            restored[file.path] = { ...file, instanceId: ++nextFileId, loading: false };
          }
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
    const gitDiffReads = new Map<string, AbortController>();
    const patchRepo = (repoPath: string, patch: Partial<RepoGitState>) =>
      set(s => ({
        gitByRepo: {
          ...s.gitByRepo,
          [repoPath]: { ...(s.gitByRepo[repoPath] ?? EMPTY_REPO), ...patch },
        },
      }));
    const runGitOp = async <T>(repoPath: string, fn: () => Promise<T>, rethrow = false): Promise<T | undefined> => {
      patchRepo(repoPath, { busy: true, error: null });
      try {
        const res = await fn();
        await get().refreshGit(repoPath);
        return res;
      } catch (err) {
        patchRepo(repoPath, { error: errMsg(err) });
        if (rethrow) throw err;
        return undefined;
      } finally {
        patchRepo(repoPath, { busy: false });
      }
    };
    const clearLoadingDir = (dirPath: string, loadingDirs: Record<string, boolean>) => {
      const next = { ...loadingDirs };
      delete next[dirPath];
      return next;
    };

    return {
      ...INITIAL_DATA,

      async loadDirectory(dirPath, force = false, signal, scope, owner) {
        if (!dirPath || signal?.aborted || get().editorSuspended) return [];
        try { owner?.assertCurrent(); } catch (e) { set({ fileTreeError: errMsg(e) }); return []; }
        if (get().directoryOwner !== (owner?.key ?? null)) {
          directories.clear();
          set({ directoryOwner: owner?.key ?? null, directoryCache: {}, loadingDirs: {}, expandedDirs: {} });
        }
        const cached = get().directoryCache[dirPath];
        if (!force && cached) return cached;
        const token = Symbol();
        directories.set(dirPath, token);
        const current = () => directories.get(dirPath) === token;
        const stop = () => {
          if (!current()) return;
          directories.delete(dirPath);
          set(s => ({ loadingDirs: clearLoadingDir(dirPath, s.loadingDirs) }));
        };
        signal?.addEventListener('abort', stop, { once: true });
        set(s => ({ loadingDirs: { ...s.loadingDirs, [dirPath]: true }, fileTreeError: null }));
        try {
          const nodes: DirectoryEntryNode[] = [];
          let offset = 0;
          for (;;) {
            const page = await daemonSdk.workspace.listDirectoryChildren(dirPath, { ...scope, offset, limit: 500 }, signal);
            owner?.assertCurrent();
            if (!current() || signal?.aborted) return [];
            nodes.push(...page.entries);
            if (!page.hasMore) break;
            if (page.nextOffset === undefined || page.nextOffset <= offset) throw new Error('Directory pagination did not advance');
            offset = page.nextOffset;
          }
          const entries = sortDirectoryEntries(nodes);
          set(s => ({ directoryCache: { ...s.directoryCache, [dirPath]: entries } }));
          return entries;
        } catch (err) {
          if (current() && !signal?.aborted) set({ fileTreeError: errMsg(err) });
          return get().directoryCache[dirPath] ?? [];
        } finally {
          signal?.removeEventListener('abort', stop);
          stop();
        }
      },

      async toggleDirectory(dirPath, scope, owner) {
        if (get().editorSuspended) return;
        const expanded = !get().expandedDirs[dirPath];
        set(s => ({ expandedDirs: { ...s.expandedDirs, [dirPath]: expanded } }));
        if (expanded && !get().directoryCache[dirPath]) await get().loadDirectory(dirPath, false, undefined, scope, owner);
      },

      async openFile(filePath, workspacePath, signal, workspaceId, owner) {
        if (!filePath || signal?.aborted || get().editorSuspended) return;
        if (detachedScope?.({ path: filePath, workspaceId: workspaceId ?? null, workspacePath: workspacePath ?? null })) return;
        const existing = get().openFiles[filePath];
        try { owner?.assertCurrent(); } catch (e) { set({ fileTreeError: errMsg(e) }); return; }
        const sameOwner = existing?.owner?.key === owner?.key &&
          ((!workspacePath && !workspaceId) || (existing && fileInWorkspace(existing, workspaceId, workspacePath)));
        if (existing && sameOwner && (existing.loaded || existing.loading || existing.dirty || existing.saving)) {
          // A save error is not a reason to reread and overwrite this buffer.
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
        if (binaryDocument(documentKind(filePath))) {
          patchFile(file, { loading: false, loaded: true });
          return; // PDF and images never pass through the text reader or writer.
        }
        const abort = () => patchFile(file, { loading: false });
        signal?.addEventListener('abort', abort, { once: true });
        try {
          const options = workspacePath || workspaceId ? { workspacePath: workspacePath ?? undefined, workspaceId: workspaceId ?? undefined } : undefined;
          const result = await daemonSdk.workspace.readFileContent(filePath, options, signal);
          if (signal?.aborted) return;
          owner?.assertCurrent();
          if (result.truncated || typeof result.content !== 'string') throw new Error('Incomplete file content; editing is disabled.');
          patchFile(file, { content: result.content, savedContent: result.content, loaded: true, loading: false });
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

      async saveFile(filePath, instanceId) {
        const file = get().openFiles[filePath];
        if (!file?.loaded || (instanceId !== undefined && instanceId !== file.instanceId)) return false;
        const participant = tabParticipants.get(file.instanceId);
        if (participant) return participant.save();
        if (binaryDocument(documentKind(filePath))) return false;
        const pending = writes.get(file.instanceId);
        if (pending) {
          // Join an identical write. A second explicit save of a newer draft
          // writes next only if that exact revision is still current.
          if (!await pending || live(file)?.revision !== file.revision) return false;
          return get().saveFile(filePath, file.instanceId);
        }
        if (!file.dirty) return true;
        const write = Promise.resolve().then(async () => {
          try {
            if (!live(file)) return false;
            file.owner?.assertCurrent();
            await daemonSdk.workspace.writeFileContent(filePath, file.content, {
              workspaceId: file.workspaceId ?? undefined, workspacePath: file.workspacePath ?? undefined,
            });
            file.owner?.assertCurrent();
            const latest = live(file);
            if (!latest) return false;
            patchFile(file, { savedContent: file.content, dirty: latest.content !== file.content, saving: false, error: null });
            return true;
          } catch (err) {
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

      async closeFile(filePath, instanceId) {
        const file = get().openFiles[filePath];
        if (!file || (instanceId !== undefined && file.instanceId !== instanceId) || get().editorSuspended) return false;
        if (!await requestDraftGuard([filePath])) return false;
        // The guard yields even on a clean tab. Recheck the live incarnation
        // directly before deleting, never use permission from an older close.
        const current = live(file);
        if (!current || current.dirty || current.saving || get().editorSuspended) return false;
        set(removeFiles(new Set([filePath])));
        return true;
      },

      async toggleFileDiffMode(filePath, repoPath, instanceId) {
        const file = get().openFiles[filePath];
        if (!file?.loaded || (instanceId !== undefined && instanceId !== file.instanceId)) return;
        if (file.diffMode) {
          diffRequests.delete(file.instanceId);
          return patchFile(file, { diffMode: false });
        }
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

      async refreshGit(repoPath, signal) {
        if (!repoPath) return;
        patchRepo(repoPath, { loading: true, error: null });
        try {
          const isRepo = await daemonSdk.git.isRepository(repoPath, signal);
          if (signal?.aborted) return;
          if (!isRepo) return patchRepo(repoPath, { isRepo: false, status: null, branches: [], worktrees: [], loading: false });
          const [status, branches, worktrees] = await Promise.all([
            daemonSdk.git.getStatus(repoPath, signal),
            daemonSdk.git.getBranches(repoPath, signal).catch(() => [] as GitBranchInfo[]),
            daemonSdk.git.listWorktrees(repoPath, signal).catch(() => [] as GitWorktreeInfo[]),
          ]);
          if (signal?.aborted) return;
          patchRepo(repoPath, {
            isRepo: true,
            status,
            branches: Array.isArray(branches) ? branches : [],
            worktrees: Array.isArray(worktrees) ? worktrees : [],
            loading: false,
            error: null,
          });
        } catch (err) {
          if (!signal?.aborted) patchRepo(repoPath, { loading: false, error: errMsg(err) });
        }
      },

      async selectGitFile(repoPath, file, signal) {
        if (signal?.aborted) return;
        gitDiffReads.get(repoPath)?.abort();
        gitDiffReads.delete(repoPath);
        if (!file) return patchRepo(repoPath, { selectedFile: null, selectedDiff: '', diffLoading: false });

        const read = new AbortController();
        gitDiffReads.set(repoPath, read);
        const cancel = () => read.abort();
        signal?.addEventListener('abort', cancel, { once: true });
        patchRepo(repoPath, { selectedFile: file, selectedDiff: '', diffLoading: true, error: null });
        try {
          let diff: string;
          if (file.untracked) {
            const fullPath = `${repoPath.replace(/[\\/]+$/, '')}/${file.path.replace(/^[/\\]+/, '')}`;
            const { content } = await daemonSdk.workspace.readFileContent(fullPath, { workspacePath: repoPath }, read.signal);
            const lines = content.split(/\r?\n/);
            diff = `--- /dev/null\n+++ b/${file.path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}`;
          } else {
            diff = await daemonSdk.git.getDiff(repoPath, { filePath: file.path, staged: file.staged, reviewSafe: true }, read.signal);
          }
          if (!read.signal.aborted) patchRepo(repoPath, { selectedDiff: diff });
        } catch (err) {
          if (!read.signal.aborted) patchRepo(repoPath, { error: errMsg(err) });
        } finally {
          signal?.removeEventListener('abort', cancel);
          if (gitDiffReads.get(repoPath) === read) {
            gitDiffReads.delete(repoPath);
            patchRepo(repoPath, { diffLoading: false });
          }
        }
      },

      stageFiles: (repoPath, files) => (files.length ? runGitOp(repoPath, () => daemonSdk.git.addFiles(repoPath, files)).then(() => {}) : Promise.resolve()),
      unstageFiles: (repoPath, files) => (files.length ? runGitOp(repoPath, () => daemonSdk.git.resetFiles(repoPath, files, true)).then(() => {}) : Promise.resolve()),
      commitChanges: (repoPath, message) =>
        message.trim()
          ? runGitOp(repoPath, async () => {
              await daemonSdk.git.commit(repoPath, message.trim());
              await get().selectGitFile(repoPath, null);
            }, true).then(() => {})
          : Promise.resolve(),
      checkoutBranch: (repoPath, branchName) => runGitOp(repoPath, () => daemonSdk.git.checkoutBranch(repoPath, branchName)).then(() => {}),
      createBranch: (repoPath, branchName, startPoint) => runGitOp(repoPath, () => daemonSdk.git.createBranch(repoPath, branchName, startPoint), true).then(() => {}),
      addWorktree: async (repoPath, branch, createBranch = false) => (await runGitOp(repoPath, () => daemonSdk.git.addWorktree(repoPath, branch, createBranch), true))!,
      removeWorktree: (repoPath, worktreePath, force = false) => runGitOp(repoPath, () => daemonSdk.git.removeWorktree(repoPath, worktreePath, force), true).then(() => {}),

      async loadTerminals(workspaceId, signal) {
        const seq = ++terminalRead;
        const owner = workspaceId ?? null;
        const current = () => seq === terminalRead && !signal?.aborted;
        set(s => ({ terminalWorkspaceId: owner, terminalLoading: !!owner, terminalError: null,
          ...(owner !== s.terminalWorkspaceId || !owner ? { terminalsById: {}, activeTerminalId: null, terminalOrder: [], terminalShells: [] } : {}),
        }));
        if (!owner) return; // terminal_list with no owner returns every workspace's terminals.
        try {
          const [shells, sessions] = await Promise.all([
            daemonSdk.terminal.getShells(signal).catch(() => [] as TerminalShellInfo[]),
            daemonSdk.terminal.list(workspaceId ?? undefined, signal),
          ]);
          if (!current()) return;
          const terminalsById: Record<string, TerminalSessionSummary> = {};
          for (const item of sessions) {
            if (item.id && (!item.workspaceId || item.workspaceId === owner)) terminalsById[item.id] = item;
          }
          const terminalOrder = Object.keys(terminalsById);
          set(s => ({
            terminalShells: shells,
            terminalsById,
            terminalOrder,
            activeTerminalId: s.activeTerminalId && terminalsById[s.activeTerminalId] ? s.activeTerminalId : (terminalOrder[0] ?? null),
            terminalLoading: false,
          }));
        } catch (err) {
          if (current()) set({ terminalLoading: false, terminalError: errMsg(err) });
        }
      },

      async createTerminal(request) {
        const owner = request.workspaceId;
        if (!owner || owner !== get().terminalWorkspaceId) throw new Error('终端所属工作区已切换');
        set({ terminalError: null });
        const created = await daemonSdk.terminal.create(request);
        if (!created.id || (created.workspaceId && created.workspaceId !== owner)) throw new Error('终端创建结果与工作区不符');
        if (owner !== get().terminalWorkspaceId) return created;
        set(s => ({
          terminalsById: { ...s.terminalsById, [created.id]: created },
          terminalOrder: s.terminalOrder.includes(created.id) ? s.terminalOrder : [...s.terminalOrder, created.id],
          activeTerminalId: created.id,
        }));
        return created;
      },

      setActiveTerminal: terminalId => set({ activeTerminalId: terminalId }),
      writeTerminal: (terminalId, data) => daemonSdk.terminal.write(terminalId, data),
      async resizeTerminal(terminalId, cols, rows) {
        await daemonSdk.terminal.resize(terminalId, cols, rows);
        set(s => (s.terminalsById[terminalId] ? { terminalsById: { ...s.terminalsById, [terminalId]: { ...s.terminalsById[terminalId], cols, rows } } } : s));
      },
      async closeTerminal(terminalId) {
        await daemonSdk.terminal.close(terminalId);
        set(s => withoutTerminal(s, terminalId));
      },
      interruptTerminal: terminalId => daemonSdk.terminal.interrupt(terminalId),
      getTerminalHistoryPage: (id, after, signal) => daemonSdk.terminal.getHistoryPage(id, after, signal),
      getTerminalHistory: terminalId => daemonSdk.terminal.getHistory(terminalId),
      reset() {
        for (const file of Object.values(get().openFiles)) retireTab(file.instanceId);
        terminalRead++;
        for (const read of gitDiffReads.values()) read.abort();
        gitDiffReads.clear();
        directories.clear();
        diffRequests.clear();
        set({ ...INITIAL_DATA });
      },
    };
  }),
);

function withoutTerminal(s: EngineeringSceneStoreState, id: string) {
  if (!s.terminalsById[id]) return s;
  const terminalsById = { ...s.terminalsById };
  delete terminalsById[id];
  const terminalOrder = s.terminalOrder.filter(other => other !== id);
  return {
    terminalsById, terminalOrder,
    activeTerminalId: s.activeTerminalId === id ? terminalOrder.at(-1) ?? null : s.activeTerminalId,
  };
}

export function reportTerminalError(err: unknown) {
  useEngineeringSceneStore.setState({ terminalError: errMsg(err) });
}

// Bind after Zustand has published the initial state: a workspace RPC may already be pending.
bindEditorDrafts(editorPort);

export function subscribeEngineeringTerminalEvents(
  listener: (event: NormalizedTerminalEvent) => void,
): () => void {
  const deliver = (parsed: NormalizedTerminalEvent) => {
    const id = parsed.terminalId;
    if (parsed.type === 'closed') {
      useEngineeringSceneStore.setState(s => withoutTerminal(s, id));
    } else if (parsed.type !== 'data' && parsed.type !== 'output') {
      useEngineeringSceneStore.setState(s => {
        const cur = s.terminalsById[id];
        if (!cur) return s;
        const patch = parsed.type === 'exit' ? { alive: false }
          : parsed.type === 'title' ? { title: parsed.title }
          : parsed.type === 'cwd' ? { cwd: parsed.cwd } : { cols: parsed.cols, rows: parsed.rows };
        return { terminalsById: { ...s.terminalsById, [id]: { ...cur, ...patch } } };
      });
    }
    listener(parsed);
  };
  const offOutput = daemonSdk.terminal.onOutput(terminalId => deliver({ type: 'output', terminalId }));
  const offClosed = daemonSdk.terminal.onClosed(terminalId => deliver({ type: 'closed', terminalId }));
  const offEvent = daemonEventStream.listen<unknown>('terminal_event', raw => {
    const parsed = parseTerminalEvent(raw);
    if (parsed) deliver(parsed);
  });
  return () => { offEvent(); offClosed(); offOutput(); };
}
