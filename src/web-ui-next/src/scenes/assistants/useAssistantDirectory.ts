import { useEffect } from 'react';
import { useIsPresent } from 'motion/react';
import { observeAssistantDirectory } from '@/domains/assistantDirectory';
import { observeSuperAgent } from '@/domains/liveOverview';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';

export function useAssistantDirectory() {
  const rows = useWorkspaceStore(s => s.assistantWorkspaces);
  const status = useWorkspaceStore(s => s.assistantDirectoryStatus);
  const rosterError = useWorkspaceStore(s => s.assistantDirectoryError);
  const refreshRoster = useWorkspaceStore(s => s.refreshAssistantDirectory);
  const snapshot = useOrchestrationStore(s => s.overview);
  const loading = useOrchestrationStore(s => s.superAgentLoading);
  const error = useOrchestrationStore(s => s.superAgentError);
  const refreshOverview = useOrchestrationStore(s => s.refreshSuperAgent);
  const present = useIsPresent();
  useEffect(() => { if (present) return observeAssistantDirectory(); }, [present]);
  useEffect(() => { if (present) return observeSuperAgent(); }, [present]);
  return {
    roster: { value: status === 'ready' || rows.length ? rows : null, loading: status === 'loading',
      error: rosterError, refresh: () => void refreshRoster() },
    overview: { value: snapshot, loading, error: snapshot ? null : error, refresh: () => void refreshOverview() },
  };
}
