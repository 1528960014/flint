export interface TerminalShellInfo {
  id: string;
  name: string;
  path: string;
  shellType?: string;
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
}

export interface CreateTerminalRequest {
  workspaceId?: string | null;
  cwd?: string;
  shell?: string;
  cols?: number;
  rows?: number;
  title?: string;
}
