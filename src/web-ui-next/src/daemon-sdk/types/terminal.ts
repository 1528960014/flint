export interface TerminalShellInfo {
  id: string;
  name: string;
  path: string;
  shellType?: string;
  available?: boolean;
  version?: string | null;
  discoverySource?: string;
  isDefault?: boolean;
}

export interface TerminalSessionSummary {
  id: string;
  title: string;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  alive: boolean;
  workspaceId?: string;
  initialCwd?: string;
  pid?: number | null;
  status?: string;
  connectionId?: string;
  source?: string;
}

export interface TerminalHistoryPage {
  sessionId: string;
  events: Array<{ cols: number; rows: number; data: string }>;
  data: string;
  historySize: number;
  nextOffset: number;
  cursor: number;
  truncated: boolean;
  cols: number;
  rows: number;
}

export interface CreateTerminalRequest {
  sessionId?: string;
  shellId?: string;
  hostWorkspaceTarget?: { rootPath: string; connectionId?: string };
  connectionId?: string;
  env?: Record<string, string>;
  source?: string;
  workspaceId?: string | null;
  cwd?: string;
  shell?: string;
  cols?: number;
  rows?: number;
  title?: string;
}
