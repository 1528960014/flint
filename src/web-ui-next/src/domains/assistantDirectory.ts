import { daemonSdk } from '@/daemon-sdk';
import { sharedSubscription } from './sharedSubscription';
import { useWorkspaceStore } from './stores/workspaceStore';

/** No workspace activation, transcript fetch or per-assistant polling on a roster update. */
export const observeAssistantDirectory = sharedSubscription(() => {
  let c = new AbortController();
  const refresh = () => void useWorkspaceStore.getState().refreshAssistantDirectory(c.signal);
  const store = useWorkspaceStore.getState();
  if (!store.loading && store.assistantDirectoryStatus !== 'ready') refresh();
  const offIdentity = daemonSdk.events.listen('workspace-identity-changed', refresh);
  const offLag = daemonSdk.events.onLagged(refresh);
  let last = daemonSdk.events.getConnectionState();
  const offState = daemonSdk.events.onStateChange(state => {
    if (state !== 'ready' && last === 'ready') {
      c.abort();
      useWorkspaceStore.setState({ assistantDirectoryStatus: 'error', assistantDirectoryError: '守护进程未连接。' });
    }
    if (state === 'ready' && last !== state) { c = new AbortController(); refresh(); }
    last = state;
  });
  return () => { c.abort(); offIdentity(); offLag(); offState(); };
});
