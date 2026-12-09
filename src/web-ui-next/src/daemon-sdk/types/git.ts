export interface GitChangedFile {
  path: string;
  status: string;
  staged: boolean;
  indexStatus?: string;
  workdirStatus?: string;
  additions?: number;
  deletions?: number;
}

export interface GitStatusSnapshot {
  branch: string;
  ahead: number;
  behind: number;
  staged: GitChangedFile[];
  unstaged: GitChangedFile[];
  untracked: string[];
  conflicts?: string[];
}

export interface GitBranchInfo {
  name: string;
  current: boolean;
  remote?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  lastCommitHash?: string;
  lastCommitDate?: string;
  lastCommitSubject?: string;
}

export interface GitCommitSummary {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  authorEmail?: string;
  date?: string;
  timestamp: number;
  parents?: string[];
  additions?: number;
  deletions?: number;
  filesChanged?: number;
}

export interface GitWorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
  isMain?: boolean;
  bare?: boolean;
}
