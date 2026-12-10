import { ChatScene } from '@/scenes/chat';
import { ToolbarModeController, ToolbarModeView } from '@/scenes/desktop-surfaces/toolbar';
import type { PrimarySceneProps } from '@/domains/contracts/navigation';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
const toolbar = new ToolbarModeController();
import.meta.hot?.dispose(() => { void toolbar.dispose(); });

export default function ChatSurface(props: PrimarySceneProps) {
  const title = useSessionCatalogStore(state => props.sessionId ? state.sessionsById[props.sessionId]?.title : undefined);
  if (!props.sessionId || !toolbar.getSnapshot().available) return <ChatScene {...props} />;
  return <ToolbarModeView controller={toolbar} sessionTitle={title} session={<ChatScene {...props} />} />;
}
