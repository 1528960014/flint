import type { WorkspaceInfo } from '@/daemon-sdk';
import type { AssistantProfileView } from '@/domains/stores/orchestrationStore';

export type DispatchTarget = Pick<AssistantProfileView, 'assistantId' | 'displayName' | 'modelId'> &
  Partial<Pick<AssistantProfileView, 'status'>>;

/** A newly created assistant need not have a history/profile card yet. When
 * hydrated, the workspace directory is authoritative, not the telemetry list. */
export function dispatchTargets(directory: readonly WorkspaceInfo[], known: boolean, profiles: readonly AssistantProfileView[]): readonly DispatchTarget[] {
  if (!known) return profiles;
  const byId = new Map(profiles.map(p => [p.assistantId, p]));
  const targets = new Map<string, DispatchTarget>();
  for (const w of directory) {
    const id = w.assistantId?.trim() || w.id;
    if (!id || !w.rootPath || (w.kind && w.kind !== 'assistant') || ('isAvailable' in w && w.isAvailable === false)) continue;
    const p = byId.get(id) ?? byId.get(w.id);
    targets.set(id, { assistantId: id, displayName: w.name || p?.displayName || id, modelId: p?.modelId, status: p?.status });
  }
  return [...targets.values()];
}
