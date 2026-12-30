import { daemonEventStream, daemonSdk } from '@/daemon-sdk';
import type {
  CreateTerminalRequest,
  GitBranchInfo,
  GitWorktreeInfo,
  TerminalHistoryPage,
  TerminalSessionSummary,
  TerminalShellInfo,
} from '@/daemon-sdk';
import { EMPTY_REPO, errMsg, parseTerminalEvent, type NormalizedTerminalEvent, type RepoGitState, type SelectedGitChange } from './engineeringSceneHelpers';

export interface GitTerminalState {
  gitByRepo: Record<string, RepoGitState>;
  terminalWorkspaceId: string | null;
  terminalsById: Record<string, TerminalSessionSummary>;
  terminalOrder: string[];
  activeTerminalId: string | null;
  terminalShells: TerminalShellInfo[];
  terminalLoading: boolean;
  terminalError: string | null;
}

export interface GitTerminalActions {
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
}

export function withoutTerminal<S extends GitTerminalState>(s: S, id: string) {
  if (!s.terminalsById[id]) return s;
  const terminalsById = { ...s.terminalsById };
  delete terminalsById[id];
  const terminalOrder = s.terminalOrder.filter(other => other !== id);
  return {
    terminalsById,
    terminalOrder,
    activeTerminalId: s.activeTerminalId === id ? (terminalOrder.at(-1) ?? null) : s.activeTerminalId,
  };
}

export function createGitTerminalSlice<S extends GitTerminalState & GitTerminalActions>(
  set: (partial: Partial<S> | ((state: S) => Partial<S>)) => void,
  get: () => S,
) {
  let terminalRead = 0;
  const gitDiffReads = new Map<string, AbortController>();

  const patchRepo = (repoPath: string, patch: Partial<RepoGitState>) =>
    set(s => ({
      gitByRepo: {
        ...s.gitByRepo,
        [repoPath]: { ...(s.gitByRepo[repoPath] ?? EMPTY_REPO), ...patch },
      },
    } as Partial<S>));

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

  const actions: GitTerminalActions = {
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
          isRepo: true, status,
          branches: Array.isArray(branches) ? branches : [],
          worktrees: Array.isArray(worktrees) ? worktrees : [],
          loading: false, error: null,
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
      set(s => ({
        terminalWorkspaceId: owner, terminalLoading: !!owner, terminalError: null,
        ...(owner !== s.terminalWorkspaceId || !owner ? { terminalsById: {}, activeTerminalId: null, terminalOrder: [], terminalShells: [] } : {}),
      } as Partial<S>));
      if (!owner) return;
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
          terminalShells: shells, terminalsById, terminalOrder,
          activeTerminalId: s.activeTerminalId && terminalsById[s.activeTerminalId] ? s.activeTerminalId : (terminalOrder[0] ?? null),
          terminalLoading: false,
        } as Partial<S>));
      } catch (err) {
        if (current()) set({ terminalLoading: false, terminalError: errMsg(err) } as Partial<S>);
      }
    },

    async createTerminal(request) {
      const owner = request.workspaceId;
      if (!owner || owner !== get().terminalWorkspaceId) throw new Error('终端所属工作区已切换');
      set({ terminalError: null } as Partial<S>);
      const created = await daemonSdk.terminal.create(request);
      if (!created.id || (created.workspaceId && created.workspaceId !== owner)) throw new Error('终端创建结果与工作区不符');
      if (owner !== get().terminalWorkspaceId) return created;
      set(s => ({
        terminalsById: { ...s.terminalsById, [created.id]: created },
        terminalOrder: s.terminalOrder.includes(created.id) ? s.terminalOrder : [...s.terminalOrder, created.id],
        activeTerminalId: created.id,
      } as Partial<S>));
      return created;
    },

    setActiveTerminal: terminalId => set({ activeTerminalId: terminalId } as Partial<S>),
    writeTerminal: (terminalId, data) => daemonSdk.terminal.write(terminalId, data),
    async resizeTerminal(terminalId, cols, rows) {
      await daemonSdk.terminal.resize(terminalId, cols, rows);
      set(s => (s.terminalsById[terminalId]
        ? ({ terminalsById: { ...s.terminalsById, [terminalId]: { ...s.terminalsById[terminalId], cols, rows } } } as Partial<S>)
        : {}));
    },
    async closeTerminal(terminalId) {
      try {
        await daemonSdk.terminal.close(terminalId);
      } catch (err) {
        const message = errMsg(err);
        if (!/not found|already closed|does not exist|no such session/i.test(message)) {
          throw err;
        }
      }
      set(s => withoutTerminal(s, terminalId) as Partial<S>);
    },
    interruptTerminal: terminalId => daemonSdk.terminal.interrupt(terminalId),
    getTerminalHistoryPage: (id, after, signal) => daemonSdk.terminal.getHistoryPage(id, after, signal),
    getTerminalHistory: terminalId => daemonSdk.terminal.getHistory(terminalId),
  };

  const resetSlice = () => {
    terminalRead++;
    for (const read of gitDiffReads.values()) read.abort();
    gitDiffReads.clear();
  };

  return { actions, resetSlice };
}

export function subscribeTerminalEventsToStore<S extends GitTerminalState>(
  setState: (updater: (state: S) => Partial<S> | S) => void,
  listener: (event: NormalizedTerminalEvent) => void,
): () => void {
  const deliver = (parsed: NormalizedTerminalEvent) => {
    const id = parsed.terminalId;
    if (parsed.type === 'closed') {
      setState(s => withoutTerminal(s, id) as Partial<S>);
    } else if (parsed.type !== 'data' && parsed.type !== 'output') {
      setState(s => {
        const cur = s.terminalsById[id];
        if (!cur) return s;
        const patch = parsed.type === 'exit' ? { alive: false }
          : parsed.type === 'title' ? { title: parsed.title }
          : parsed.type === 'cwd' ? { cwd: parsed.cwd } : { cols: parsed.cols, rows: parsed.rows };
        return { terminalsById: { ...s.terminalsById, [id]: { ...cur, ...patch } } } as Partial<S>;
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
