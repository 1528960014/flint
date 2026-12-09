export interface SuperAgentMissionSummary {
  missionId: string;
  title: string;
  status: 'planned' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  leadAssistantId: string;
  kind?: 'solo' | 'squad';
  summary?: string;
  workflowId?: string;
  dependsOnMissionIds?: string[];
  artifacts?: Array<Record<string, unknown>>;
  workspacePath?: string;
  createdAt?: number | string;
  updatedAt?: number | string;
}

export interface SuperAgentWorkerSummary {
  workerId: string;
  title?: string;
  status: string;
  missionId?: string;
  templateId?: string;
  branch?: string;
}

export interface SuperAgentAlertSummary {
  alertId: string;
  kind: string;
  title: string;
  detail?: string;
  severity?: 'info' | 'warning' | 'danger';
  status?: string;
  relatedAssistantIds?: string[];
  createdAt?: number | string;
}

export interface SuperAgentOverviewSnapshot {
  missions: SuperAgentMissionSummary[];
  workers: SuperAgentWorkerSummary[];
  approvals: Array<Record<string, unknown>>;
  pendingApprovals?: Array<Record<string, unknown>>;
  alerts: SuperAgentAlertSummary[];
  activeAlerts?: SuperAgentAlertSummary[];
  profiles?: Array<Record<string, unknown>>;
  workflowDrafts?: Array<Record<string, unknown>>;
  delegations?: Array<Record<string, unknown>>;
  activeThreads?: Array<Record<string, unknown>>;
  recentTimeline?: Array<Record<string, unknown>>;
  chiefConfig?: Record<string, unknown>;
}

export interface BackgroundJobSummary {
  jobId: string;
  title: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  exitCode?: number | null;
  startedAt?: number;
  finishedAt?: number | null;
}
