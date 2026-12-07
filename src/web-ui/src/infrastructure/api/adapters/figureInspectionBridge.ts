import type { WrittenFigureRequest } from '@/tools/visualize/backgroundInspection';
import { getActiveSurfaceId, isLocalSurface } from '@/infrastructure/peer-device/deviceSurface';
import { emitDesktopEvent, listenDesktopEvent } from '@/infrastructure/desktop-host';

/** Local to the producing desktop. No relay, peer routing or selected chat is involved. */
export function listenForFigureChecks() {
  return listenDesktopEvent<{ id: string; request: WrittenFigureRequest }>('figure-check', async (payload) => {
    const { id, request } = payload;
    if (!/^[0-9a-f-]{36}$/i.test(id) || typeof request?.source !== 'string') return;
    let result;
    try {
      const { inspectWrittenFigure } = await import('@/tools/visualize/backgroundInspection');
      const checked = await inspectWrittenFigure(request, async sessionId => {
        const { flowChatStore } = await import('@/flow_chat/store/FlowChatStore');
        if (isLocalSurface(getActiveSurfaceId())) return flowChatStore.getState().sessions.get(sessionId);
      }, () => emitDesktopEvent('figure-check-stage-' + id));
      result = { Ok: checked };
    } catch (e) {
      result = { Err: e instanceof Error ? e.message : String(e) };
    }
    await emitDesktopEvent('figure-check-result-' + id, result);
  });
}
