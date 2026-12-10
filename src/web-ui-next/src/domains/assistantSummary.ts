import type { WorkspaceInfo, SuperAgentOverviewSnapshot } from '@/daemon-sdk';

export type AssistantWorkspace = WorkspaceInfo;

export function canonicalAssistantId(ws: AssistantWorkspace): string {
  return ws.assistantId?.trim() || ws.id;
}

export function assistantName(ws: AssistantWorkspace): string {
  const name = ws.identity?.name;
  return typeof name === 'string' && name.trim() ? name.trim() : ws.name;
}

export function usableWorkspace(ws: AssistantWorkspace): boolean {
  return Boolean(ws.id.trim() && ws.rootPath.trim() && ws.isAvailable !== false &&
    (!ws.kind || ws.kind === 'assistant') && (!ws.workspaceKind || ws.workspaceKind === 'assistant'));
}

interface RunningTask { id: string; title: string }
export interface AssistantSummary {
  workspace: AssistantWorkspace;
  name: string;
  engine: string;
  specialties: string[];
  /** null = no overview, never claim idle/zero in that case. One row per mission. */
  tasks: RunningTask[] | null;
}

export function summarizeAssistant(ws: AssistantWorkspace, overview: SuperAgentOverviewSnapshot | null): AssistantSummary {
  const canonical = canonicalAssistantId(ws);
  const owns = (id: unknown) => id === canonical || id === ws.id;
  const profile = overview?.profiles?.find(p => p.assistantId === canonical)
    ?? overview?.profiles?.find(p => owns(p.assistantId));
  const harness = ws.harnessType?.trim();
  const engine = harness
    ? /^(builtin|flint)$/i.test(harness) ? 'Standard' : harness
    : typeof profile?.engine === 'string' && profile.engine ? profile.engine : 'Standard';

  const running = new Map<string, RunningTask>();
  function add(id: unknown, title: unknown) {
    if (typeof id !== 'string' || !id || running.has(id)) return;
    running.set(id, { id, title: typeof title === 'string' && title ? title : id });
  }
  if (overview) {
    for (const m of overview.missions) {
      if (m.status === 'running' && owns(m.leadAssistantId)) add(m.missionId, m.title);
    }
    for (const d of overview.delegations ?? []) {
      const target = d.targetWorkspaceId ? d.targetWorkspaceId === ws.id : owns(d.targetAssistantId);
      if (d.status === 'running' && target) add(d.missionId ?? d.delegationId, d.title);
    }
    for (const w of overview.workers) {
      // normalizeWorker preserves leadAssistantId from WorkerRunRecord.
      if (w.status === 'running' && 'leadAssistantId' in w && owns(w.leadAssistantId)) {
        add(w.missionId ?? w.workerId, w.title);
      }
    }
  }
  const specialties = Array.isArray(profile?.specialties)
    ? profile.specialties.filter((v): v is string => typeof v === 'string' && !!v.trim()) : [];
  return { workspace: ws, name: assistantName(ws), engine, specialties: [...new Set(specialties)],
    tasks: overview ? [...running.values()] : null };
}
