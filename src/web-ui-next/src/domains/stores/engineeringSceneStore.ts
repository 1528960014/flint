import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import { daemonEventStream, daemonSdk } from '@/daemon-sdk';
import type {
  CreateTerminalRequest,
  DirectoryEntryNode,
  GitBranchInfo,
  GitWorktreeInfo,
  TerminalSessionSummary,
  TerminalShellInfo,
} from '@/daemon-sdk';
import {
  EMPTY_REPO,
  errMsg,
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
  directoryCache: Record<string, DirectoryEntryNode[]>;
  expandedDirs: Record<string, boolean>;
  loadingDirs: Record<string, boolean>;
  fileTreeError: string | null;
  openFiles: Record<string, OpenEditorFile>;
  openFileOrder: string[];
  activeFilePath: string | null;
  gitByRepo: Record<string, RepoGitState>;
  terminalsById: Record<string, TerminalSessionSummary>;
  terminalOrder: string[];
  activeTerminalId: string | null;
  terminalShells: TerminalShellInfo[];
  terminalLoading: boolean;
  terminalError: string | null;
  loadDirectory: (dirPath: string, force?: boolean, signal?: AbortSignal) => Promise<DirectoryEntryNode[]>;
  toggleDirectory: (dirPath: string) => Promise<void>;
  openFile: (filePath: string, workspacePath?: string | null, signal?: AbortSignal) => Promise<void>;
  setActiveFile: (filePath: string | null) => void;
  updateFileDraft: (filePath: string, content: string) => void;
  saveFile: (filePath: string) => Promise<void>;
  closeFile: (filePath: string) => void;
  toggleFileDiffMode: (filePath: string, repoPath?: string | null) => Promise<void>;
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
  getTerminalHistory: (terminalId: string) => Promise<string>;
  reset: () => void;
}

const INITIAL_DATA = {
  directoryCache: {} as Record<string, DirectoryEntryNode[]>,
  expandedDirs: {} as Record<string, boolean>,
  loadingDirs: {} as Record<string, boolean>,
  fileTreeError: null as string | null,
  openFiles: {} as Record<string, OpenEditorFile>,
  openFileOrder: [] as string[],
  activeFilePath: null as string | null,
  gitByRepo: {} as Record<string, RepoGitState>,
  terminalsById: {} as Record<string, TerminalSessionSummary>,
  terminalOrder: [] as string[],
  activeTerminalId: null as string | null,
  terminalShells: [] as TerminalShellInfo[],
  terminalLoading: false,
  terminalError: null as string | null,
};

export const useEngineeringSceneStore = create<EngineeringSceneStoreState>()(
  subscribeWithSelector((set, get) => {
    const patchFile = (filePath: string, patch: Partial<OpenEditorFile>) =>
      set(s =>
        s.openFiles[filePath]
          ? { openFiles: { ...s.openFiles, [filePath]: { ...s.openFiles[filePath], ...patch } } }
          : s,
      );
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

      async loadDirectory(dirPath, force = false, signal) {
        if (!dirPath) return [];
        const cached = get().directoryCache[dirPath];
        if (!force && cached) return cached;
        set(s => ({ loadingDirs: { ...s.loadingDirs, [dirPath]: true }, fileTreeError: null }));
        try {
          const page = await daemonSdk.workspace.listDirectoryChildren(dirPath, { offset: 0, limit: 500 }, signal);
          if (signal?.aborted) return [];
          const entries = sortDirectoryEntries(page.entries ?? []);
          set(s => ({
            directoryCache: { ...s.directoryCache, [dirPath]: entries },
            loadingDirs: clearLoadingDir(dirPath, s.loadingDirs),
          }));
          return entries;
        } catch (err) {
          if (!signal?.aborted) {
            set(s => ({ loadingDirs: clearLoadingDir(dirPath, s.loadingDirs), fileTreeError: errMsg(err) }));
          }
          return [];
        }
      },

      async toggleDirectory(dirPath) {
        const nextExpanded = !get().expandedDirs[dirPath];
        set(s => ({ expandedDirs: { ...s.expandedDirs, [dirPath]: nextExpanded } }));
        if (nextExpanded && !get().directoryCache[dirPath]) await get().loadDirectory(dirPath);
      },

      async openFile(filePath, workspacePath, signal) {
        const existing = get().openFiles[filePath];
        if (existing && !existing.error) return set({ activeFilePath: filePath });
        set(s => ({
          activeFilePath: filePath,
          openFileOrder: s.openFileOrder.includes(filePath) ? s.openFileOrder : [...s.openFileOrder, filePath],
          openFiles: {
            ...s.openFiles,
            [filePath]: {
              path: filePath,
              name: fileNameOf(filePath),
              content: existing?.content ?? '',
              savedContent: existing?.savedContent ?? '',
              dirty: false,
              loading: true,
              saving: false,
              error: null,
              diffMode: false,
              originalContent: null,
            },
          },
        }));
        try {
          const res = await daemonSdk.workspace.readFileContent(
            filePath,
            workspacePath ? { workspacePath } : undefined,
            signal,
          );
          if (!signal?.aborted) {
            patchFile(filePath, { content: res.content, savedContent: res.content, dirty: false, loading: false, error: null });
          }
        } catch (err) {
          if (!signal?.aborted) patchFile(filePath, { loading: false, error: errMsg(err) });
        }
      },

      setActiveFile: filePath => set({ activeFilePath: filePath }),

      updateFileDraft(filePath, content) {
        const cur = get().openFiles[filePath];
        if (cur) patchFile(filePath, { content, dirty: content !== cur.savedContent, error: null });
      },

      async saveFile(filePath) {
        const cur = get().openFiles[filePath];
        if (!cur || cur.saving) return;
        patchFile(filePath, { saving: true, error: null });
        try {
          await daemonSdk.workspace.writeFileContent(filePath, cur.content);
          const latest = get().openFiles[filePath];
          if (latest) patchFile(filePath, { savedContent: cur.content, dirty: latest.content !== cur.content, saving: false, error: null });
        } catch (err) {
          patchFile(filePath, { saving: false, error: errMsg(err) });
        }
      },

      closeFile(filePath) {
        set(s => {
          const openFileOrder = s.openFileOrder.filter(p => p !== filePath);
          const openFiles = { ...s.openFiles };
          delete openFiles[filePath];
          return {
            openFiles,
            openFileOrder,
            activeFilePath: s.activeFilePath === filePath ? (openFileOrder[openFileOrder.length - 1] ?? null) : s.activeFilePath,
          };
        });
      },

      async toggleFileDiffMode(filePath, repoPath) {
        const cur = get().openFiles[filePath];
        if (!cur) return;
        if (cur.diffMode) return patchFile(filePath, { diffMode: false });
        let originalContent = cur.savedContent;
        if (repoPath) {
          try {
            originalContent = await daemonSdk.git.getFileContent(repoPath, relPath(filePath, repoPath), 'HEAD');
          } catch {
            originalContent = cur.savedContent;
          }
        }
        patchFile(filePath, { diffMode: true, originalContent });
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
        if (!file) return patchRepo(repoPath, { selectedFile: null, selectedDiff: '', diffLoading: false });
        patchRepo(repoPath, { selectedFile: file, diffLoading: true, error: null });
        try {
          let diff: string;
          if (file.untracked) {
            const fullPath = `${repoPath.replace(/[\\/]+$/, '')}/${file.path.replace(/^[/\\]+/, '')}`;
            const { content } = await daemonSdk.workspace.readFileContent(fullPath, { workspacePath: repoPath }, signal);
            const lines = content.split(/\r?\n/);
            diff = `--- /dev/null\n+++ b/${file.path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}`;
          } else {
            diff = await daemonSdk.git.getDiff(repoPath, { filePath: file.path, staged: file.staged }, signal);
          }
          if (!signal?.aborted) patchRepo(repoPath, { selectedFile: file, selectedDiff: diff, diffLoading: false });
        } catch (err) {
          if (!signal?.aborted) patchRepo(repoPath, { diffLoading: false, error: errMsg(err) });
        }
      },

      stageFiles: (repoPath, files) => (files.length ? runGitOp(repoPath, () => daemonSdk.git.addFiles(repoPath, files)).then(() => {}) : Promise.resolve()),
      unstageFiles: (repoPath, files) => (files.length ? runGitOp(repoPath, () => daemonSdk.git.resetFiles(repoPath, files, true)).then(() => {}) : Promise.resolve()),
      commitChanges: (repoPath, message) =>
        message.trim()
          ? runGitOp(repoPath, async () => {
              await daemonSdk.git.commit(repoPath, message.trim());
              patchRepo(repoPath, { selectedFile: null, selectedDiff: '' });
            }, true).then(() => {})
          : Promise.resolve(),
      checkoutBranch: (repoPath, branchName) => runGitOp(repoPath, () => daemonSdk.git.checkoutBranch(repoPath, branchName)).then(() => {}),
      createBranch: (repoPath, branchName, startPoint) => runGitOp(repoPath, () => daemonSdk.git.createBranch(repoPath, branchName, startPoint), true).then(() => {}),
      addWorktree: async (repoPath, branch, createBranch = false) => (await runGitOp(repoPath, () => daemonSdk.git.addWorktree(repoPath, branch, createBranch), true))!,
      removeWorktree: (repoPath, worktreePath, force = false) => runGitOp(repoPath, () => daemonSdk.git.removeWorktree(repoPath, worktreePath, force), true).then(() => {}),

      async loadTerminals(workspaceId, signal) {
        set({ terminalLoading: true, terminalError: null });
        try {
          const [shells, sessions] = await Promise.all([
            daemonSdk.terminal.getShells(signal).catch(() => [] as TerminalShellInfo[]),
            daemonSdk.terminal.list(workspaceId ?? undefined, signal),
          ]);
          if (signal?.aborted) return;
          const terminalsById: Record<string, TerminalSessionSummary> = {};
          const terminalOrder = sessions.map(item => ((terminalsById[item.id] = item), item.id));
          set(s => ({
            terminalShells: shells,
            terminalsById,
            terminalOrder,
            activeTerminalId: s.activeTerminalId && terminalsById[s.activeTerminalId] ? s.activeTerminalId : (terminalOrder[0] ?? null),
            terminalLoading: false,
          }));
        } catch (err) {
          if (!signal?.aborted) set({ terminalLoading: false, terminalError: errMsg(err) });
        }
      },

      async createTerminal(request) {
        set({ terminalError: null });
        const created = await daemonSdk.terminal.create(request);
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
        set(s => {
          const terminalsById = { ...s.terminalsById };
          delete terminalsById[terminalId];
          const terminalOrder = s.terminalOrder.filter(id => id !== terminalId);
          return {
            terminalsById,
            terminalOrder,
            activeTerminalId: s.activeTerminalId === terminalId ? (terminalOrder[terminalOrder.length - 1] ?? null) : s.activeTerminalId,
          };
        });
      },
      interruptTerminal: terminalId => daemonSdk.terminal.interrupt(terminalId),
      getTerminalHistory: terminalId => daemonSdk.terminal.getHistory(terminalId),
      reset: () => set({ ...INITIAL_DATA }),
    };
  }),
);

export function subscribeEngineeringTerminalEvents(
  listener: (event: NormalizedTerminalEvent) => void,
): () => void {
  return daemonEventStream.listen<unknown>('terminal_event', raw => {
    const parsed = parseTerminalEvent(raw);
    if (!parsed) return;
    if (parsed.type === 'exit' || parsed.type === 'title' || parsed.type === 'cwd') {
      useEngineeringSceneStore.setState(s => {
        const cur = s.terminalsById[parsed.terminalId];
        if (!cur) return s;
        const next = parsed.type === 'exit' ? { ...cur, alive: false } : parsed.type === 'title' ? { ...cur, title: parsed.title } : { ...cur, cwd: parsed.cwd };
        return { terminalsById: { ...s.terminalsById, [parsed.terminalId]: next } };
      });
    }
    listener(parsed);
  });
}
