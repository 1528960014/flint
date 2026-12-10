import type { RefObject } from 'react';
import { VoiceComposerSlot } from '@/scenes/desktop-surfaces';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { updateComposer } from '@/domains/chat-engine/composerDraft';

export default function VoiceSlot({sessionId, workspaceId, disabled, composerRef}: {
  sessionId: string; workspaceId: string; disabled: boolean; composerRef: RefObject<HTMLElement | null>;
}) {
  const draftKey = JSON.stringify([workspaceId, sessionId]);
  const current = () => {
    const shell = useAppShellStore.getState();
    return !disabled && shell.activeScene === 'chat' && !shell.settingsOpen && !shell.searchOpen &&
      useSessionCatalogStore.getState().activeSessionId === sessionId && useWorkspaceStore.getState().activeWorkspaceId === workspaceId;
  };
  return <VoiceComposerSlot target={{sessionId, draftKey}} disabled={disabled} composerRef={composerRef}
    isTargetActive={t => t.draftKey === draftKey && current()} onInsertDraft={(t,text) => {
      if (t.sessionId !== sessionId || !current()) throw Error('会话已切换');
      updateComposer(sessionId, draft => ({text: draft.text + text}));
    }} onOpenSettings={() => useAppShellStore.getState().openSettings('voice')} />;
}
