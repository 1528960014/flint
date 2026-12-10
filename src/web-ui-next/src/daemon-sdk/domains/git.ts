import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type {
  GitBranchInfo,
  GitChangedFile,
  GitCommitSummary,
  GitDiffOptions,
  GitOperationResult,
  GitPullOptions,
  GitPushOptions,
  GitStatusSnapshot,
  GitWorktreeInfo,
} from '../types/git';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === 'object' ? (v as Rec) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

function normalizeFileList(raw: unknown, staged: boolean): GitChangedFile[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(item => {
      const f = rec(item);
      return {
        path: str(f.path) ?? '',
        status: str(f.status) ?? 'M',
        staged,
        indexStatus: str(f.indexStatus) ?? str(f.index_status),
        workdirStatus: str(f.workdirStatus) ?? str(f.workdir_status),
        additions: num(f.additions),
        deletions: num(f.deletions),
      };
    })
    .filter(f => Boolean(f.path));
}

function normalizeGitStatus(raw: unknown): GitStatusSnapshot {
  const r = rec(raw);
  return {
    branch: str(r.branch) ?? str(r.current_branch) ?? 'HEAD',
    ahead: num(r.ahead) ?? 0,
    behind: num(r.behind) ?? 0,
    staged: normalizeFileList(r.staged, true),
    unstaged: normalizeFileList(r.unstaged, false),
    untracked: Array.isArray(r.untracked)
      ? r.untracked.filter((v): v is string => typeof v === 'string')
      : [],
    conflicts: Array.isArray(r.conflicts)
      ? r.conflicts.filter((v): v is string => typeof v === 'string')
      : undefined,
  };
}

function normalizeGitBranch(raw: unknown): GitBranchInfo {
  const r = rec(raw);
  const upstream = str(r.upstream);
  return {
    name: str(r.name) ?? '',
    current: Boolean(r.current),
    remote: str(r.remote) ?? (r.remote === true ? 'origin' : upstream),
    upstream,
    ahead: num(r.ahead),
    behind: num(r.behind),
    lastCommitHash: str(r.lastCommitHash) ?? str(r.last_commit),
    lastCommitDate: str(r.lastCommitDate) ?? str(r.last_commit_date),
    lastCommitSubject: str(r.lastCommitSubject),
  };
}

function normalizeGitCommit(raw: unknown): GitCommitSummary {
  const r = rec(raw);
  const hash = str(r.hash) ?? '';
  const dateStr = str(r.date);
  const parsedDate = dateStr ? Date.parse(dateStr) : Number.NaN;
  const timestamp =
    num(r.timestamp) ?? (Number.isFinite(parsedDate) ? parsedDate : 0);
  return {
    hash,
    shortHash: str(r.shortHash) ?? str(r.short_hash) ?? hash.slice(0, 7),
    subject: str(r.subject) ?? str(r.message) ?? '',
    author: str(r.author) ?? '',
    authorEmail: str(r.authorEmail) ?? str(r.author_email),
    date: dateStr,
    timestamp,
    parents: Array.isArray(r.parents)
      ? r.parents.filter((v): v is string => typeof v === 'string')
      : undefined,
    additions: num(r.additions),
    deletions: num(r.deletions),
    filesChanged: num(r.filesChanged) ?? num(r.files_changed),
  };
}

function normalizeWorktree(raw: unknown): GitWorktreeInfo {
  const r = rec(raw);
  return {
    path: str(r.path) ?? '',
    branch: str(r.branch),
    head: str(r.head),
    isMain:
      typeof r.isMain === 'boolean'
        ? r.isMain
        : typeof r.is_main === 'boolean'
          ? r.is_main
          : undefined,
    isLocked: typeof r.isLocked === 'boolean' ? r.isLocked : undefined,
    isPrunable: typeof r.isPrunable === 'boolean' ? r.isPrunable : undefined,
    bare: typeof r.bare === 'boolean' ? r.bare : undefined,
  };
}

export function createGitDomain(rpc: DaemonRpcClient = daemonRpc) {
  const operation = async (command: string, args: Rec, tier: 'standard' | 'heavy' = 'standard') => {
    const result = await rpc.invoke<GitOperationResult>(command, args, { timeoutTier: tier, idempotent: false });
    if (result?.success !== true) throw new Error(result?.error || command + ': operation not confirmed');
    return result;
  };
  return {
    isRepository(repoPath: string, signal?: AbortSignal): Promise<boolean> {
      return rpc.invoke<boolean>(
        'git_is_repository',
        { repoPath },
        { timeoutTier: 'fast', idempotent: true, signal },
      );
    },
    async getStatus(repoPath: string, signal?: AbortSignal): Promise<GitStatusSnapshot> {
      const raw = await rpc.invoke<unknown>(
        'git_get_status',
        { repoPath },
        { timeoutTier: 'standard', idempotent: true, signal },
      );
      return normalizeGitStatus(raw);
    },
    async getBranches(repoPath: string, signal?: AbortSignal): Promise<GitBranchInfo[]> {
      const raw = await rpc.invoke<unknown[]>(
        'git_get_enhanced_branches',
        { repoPath },
        { timeoutTier: 'standard', idempotent: true, signal },
      );
      return Array.isArray(raw) ? raw.map(normalizeGitBranch).filter(b => Boolean(b.name)) : [];
    },
    async getCommits(
      repoPath: string,
      maxCount = 50,
      signal?: AbortSignal,
    ): Promise<GitCommitSummary[]> {
      const raw = await rpc.invoke<unknown[]>(
        'git_get_commits',
        { repoPath, maxCount },
        { timeoutTier: 'standard', idempotent: true, signal },
      );
      return Array.isArray(raw) ? raw.map(normalizeGitCommit).filter(c => Boolean(c.hash)) : [];
    },
    getDiff(
      repoPath: string,
      params: GitDiffOptions = {},
      signal?: AbortSignal,
    ): Promise<string> {
      return rpc.invoke<string>(
        'git_get_diff',
        { repoPath, params },
        { timeoutTier: 'standard', idempotent: true, signal },
      );
    },
    getFileContent(
      repoPath: string,
      filePath: string,
      commit = 'HEAD',
      signal?: AbortSignal,
    ): Promise<string> {
      return rpc.invoke<string>(
        'git_get_file_content',
        { repoPath, filePath, commit },
        { timeoutTier: 'standard', idempotent: true, quiet: true, signal },
      );
    },
    addFiles(repoPath: string, files: string[]): Promise<GitOperationResult> {
      return operation('git_add_files', { repoPath, files });
    },
    resetFiles(repoPath: string, files: string[], staged = true): Promise<GitOperationResult> {
      return operation('git_reset_files', { repoPath, files, staged });
    },
    commit(repoPath: string, message: string): Promise<GitOperationResult> {
      return operation('git_commit', { repoPath, message });
    },
    checkoutBranch(repoPath: string, branchName: string): Promise<GitOperationResult> {
      return operation('git_checkout_branch', { repoPath, branchName });
    },
    createBranch(repoPath: string, branchName: string, startPoint?: string): Promise<GitOperationResult> {
      return operation('git_create_branch', { repoPath, branchName, ...(startPoint ? { startPoint } : {}) });
    },
    push(repoPath: string, params: GitPushOptions = {}): Promise<GitOperationResult> {
      return operation('git_push', { repoPath, params }, 'heavy');
    },
    pull(repoPath: string, params: GitPullOptions = {}): Promise<GitOperationResult> {
      return operation('git_pull', { repoPath, params }, 'heavy');
    },
    async listWorktrees(repoPath: string, signal?: AbortSignal): Promise<GitWorktreeInfo[]> {
      const raw = await rpc.invoke<unknown[]>(
        'git_list_worktrees',
        { repoPath },
        { timeoutTier: 'standard', idempotent: true, signal },
      );
      return Array.isArray(raw) ? raw.map(normalizeWorktree).filter(w => Boolean(w.path)) : [];
    },
    async addWorktree(
      repoPath: string,
      branch: string,
      createBranch = false,
    ): Promise<GitWorktreeInfo> {
      const raw = await rpc.invoke<unknown>(
        'git_add_worktree',
        { repoPath, branch, createBranch },
        { timeoutTier: 'standard', idempotent: false },
      );
      return normalizeWorktree(raw);
    },
    removeWorktree(repoPath: string, worktreePath: string, force = false): Promise<GitOperationResult> {
      return operation('git_remove_worktree', { repoPath, worktreePath, force });
    },
  };
}

export const gitDomain = createGitDomain();
