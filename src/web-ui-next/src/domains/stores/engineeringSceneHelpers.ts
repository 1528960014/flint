import type {
  DirectoryEntryNode,
  GitBranchInfo,
  GitStatusSnapshot,
  GitWorktreeInfo,
} from '@/daemon-sdk';

export interface FileSaveConflict {
  diskContent: string;
  diskHash: string;
}

export interface OpenEditorFile {
  owner?: import('../contracts/fileExecution').WorkbenchFiles;
  instanceId: number;
  revision: number;
  workspaceId: string | null;
  workspacePath: string | null;
  /** A complete editable disk snapshot was successfully read, even if empty. */
  loaded: boolean;
  path: string;
  name: string;
  content: string;
  savedContent: string;
  savedHash?: string;
  conflict?: FileSaveConflict;
  dirty: boolean;
  loading: boolean;
  saving: boolean;
  error: string | null;
  diffMode: boolean;
  originalContent: string | null;
}

export const workspaceRootKey = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '');

export function fileInWorkspace(file: Pick<OpenEditorFile, 'path' | 'workspaceId' | 'workspacePath'>, id?: string | null, root?: string | null) {
  if (file.workspaceId && id && file.workspaceId !== id) return false;
  if (file.workspacePath && root) return workspaceRootKey(file.workspacePath) === workspaceRootKey(root);
  if (file.workspaceId && id) return file.workspaceId === id;
  return !!root && workspaceRootKey(file.path).startsWith(workspaceRootKey(root) + '/');
}

export interface SelectedGitChange {
  path: string;
  staged: boolean;
  untracked?: boolean;
}

export interface RepoGitState {
  isRepo: boolean;
  status: GitStatusSnapshot | null;
  branches: GitBranchInfo[];
  worktrees: GitWorktreeInfo[];
  loading: boolean;
  busy: boolean;
  error: string | null;
  selectedFile: SelectedGitChange | null;
  selectedDiff: string;
  diffLoading: boolean;
}

export type NormalizedTerminalEvent =
  | { type: 'data'; terminalId: string; data: string }
  | { type: 'exit'; terminalId: string; exitCode: number | null }
  | { type: 'output'; terminalId: string }
  | { type: 'closed'; terminalId: string }
  | { type: 'title'; terminalId: string; title: string }
  | { type: 'cwd'; terminalId: string; cwd: string }
  | { type: 'resized'; terminalId: string; cols: number; rows: number };

export const EMPTY_REPO: RepoGitState = {
  isRepo: false,
  status: null,
  branches: [],
  worktrees: [],
  loading: false,
  busy: false,
  error: null,
  selectedFile: null,
  selectedDiff: '',
  diffLoading: false,
};

export const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function sha256Text(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export function isFileConflictError(err: unknown): boolean {
  return /\bFILE_CONFLICT\b/i.test(errMsg(err));
}

const rec = (raw: unknown): Record<string, unknown> =>
  raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);

export const fileNameOf = (p: string): string =>
  p.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? p;

export const relPath = (filePath: string, repoPath: string): string => {
  const f = filePath.replace(/\\/g, '/');
  const r = repoPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return f.startsWith(`${r}/`) ? f.slice(r.length + 1) : f;
};

export function sortDirectoryEntries(entries: DirectoryEntryNode[]): DirectoryEntryNode[] {
  return [...entries].sort((a, b) =>
    a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1,
  );
}

export function parseTerminalEvent(raw: unknown): NormalizedTerminalEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = rec(raw);
  const p = r.payload && typeof r.payload === 'object' ? rec(r.payload) : r;
  const terminalId = str(p.session_id) ?? str(p.terminalId) ?? str(p.terminal_id) ?? '';
  if (!terminalId) return null;
  if (r.type === 'Data' && typeof p.data === 'string') return { type: 'data', terminalId, data: p.data };
  if (r.type === 'Exit') return { type: 'exit', terminalId, exitCode: num(p.exit_code) ?? null };
  if (r.type === 'SessionDestroyed') return { type: 'closed', terminalId };
  if (r.type === 'TitleChanged' && typeof p.title === 'string') return { type: 'title', terminalId, title: p.title };
  if (r.type === 'CwdChanged' && typeof p.cwd === 'string') return { type: 'cwd', terminalId, cwd: p.cwd };
  if (r.type === 'Resized' && typeof p.cols === 'number' && typeof p.rows === 'number') {
    return { type: 'resized', terminalId, cols: p.cols, rows: p.rows };
  }
  return null;
}
