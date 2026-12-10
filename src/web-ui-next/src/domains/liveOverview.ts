import { sharedSubscription } from './sharedSubscription';
import { useOrchestrationStore } from './stores/orchestrationStore';

// The rail, assistant directory and command center may coexist. Do not start
// three overview reads or attach Spark/MCP listeners just to paint a badge.
export const observeSuperAgent = sharedSubscription(() => {
  const controller = new AbortController();
  const store = useOrchestrationStore.getState();
  const off = store.bindDaemonEvents('overview');
  void store.refreshSuperAgent(controller.signal);
  return () => { controller.abort(); off(); };
});
