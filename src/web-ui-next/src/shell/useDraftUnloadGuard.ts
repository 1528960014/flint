import { useEffect } from 'react';
import { hasAtRiskEditorDrafts, requestDraftGuard } from '@/domains/draftGuard';
import { useAppShellStore } from '@/domains/stores/appShellStore';

/** Reload, app menu and tray quit can bypass the main-window close request.
 * Veto the unload synchronously, then ask in the still-live document. Do not
 * guess whether the original action was reload, navigation or app shutdown.
 */
export function useDraftUnloadGuard(): void {
  useEffect(() => {
    const onUnload = (event: BeforeUnloadEvent) => {
      if (!hasAtRiskEditorDrafts()) return;
      event.preventDefault();
      // Electron supports returnValue for beforeunload; preventDefault alone
      // is insufficient on some versions.
      event.returnValue = false;
      void requestDraftGuard().then(allowed => {
        if (allowed) useAppShellStore.getState().pushToast({
          tone: 'info', title: '草稿已处理，可以再次关闭或刷新窗口。',
        });
      });
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);
}
