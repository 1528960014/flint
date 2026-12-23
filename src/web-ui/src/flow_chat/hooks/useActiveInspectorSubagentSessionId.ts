import { useAgentCanvasStore } from '@/app/components/panels/content-canvas/stores';

/**
 * Returns the currently inspected child subagent session ID in the active aux-pane tab,
 * or null when no subagent tab is active (safe when store is stubbed in tests).
 */
export function useActiveInspectorSubagentSessionId(): string | null {
  if (typeof useAgentCanvasStore !== 'function') {
    return null;
  }
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return useAgentCanvasStore((state) => {
    const activeGroup = state.activeGroupId === 'primary'
      ? state.primaryGroup
      : state.activeGroupId === 'secondary'
        ? state.secondaryGroup
        : state.tertiaryGroup;
    const activeTabId = activeGroup?.activeTabId;
    if (!activeTabId) return null;
    const tab = activeGroup.tabs.find((item) => item.id === activeTabId && !item.isHidden);
    if (!tab || tab.content?.type !== 'btw-session') return null;
    const data = tab.content.data as { childSessionId?: string } | undefined;
    return typeof data?.childSessionId === 'string' ? data.childSessionId : null;
  });
}
