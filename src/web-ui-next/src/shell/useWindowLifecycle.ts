import { useLayoutEffect, useState } from 'react';
import { getMainWindowBridge } from '@/daemon-sdk/hostBridge';
import {
  controlMainWindow,
  finishMainWindowClose,
  MAIN_WINDOW_CLOSE_REQUESTED,
  readCloseBehavior,
  readMainWindowState,
  type CloseAction,
  type WindowControl,
} from '@/daemon-sdk/mainWindow';
import { requestDraftGuard } from '@/domains/draftGuard';
import { useAppShellStore } from '@/domains/stores/appShellStore';

type ChooseCloseAction = (action: CloseAction | null) => void;

function reportWindowError(error: unknown): void {
  useAppShellStore.getState().pushToast({
    tone: 'danger',
    title: '窗口操作失败',
    description: error instanceof Error ? error.message : String(error),
  });
}

export function useWindowLifecycle() {
  const host = getMainWindowBridge();
  const [chooseCloseAction, setChooseCloseAction] = useState<ChooseCloseAction | null>(null);

  useLayoutEffect(() => {
    if (!host) return;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const { setWindowState } = useAppShellStore.getState();
    let closing = false;
    let cancelChoice: (() => void) | undefined;
    let stateRead = 0;
    let focusEvent = 0;

    const syncState = async () => {
      const read = ++stateRead;
      const focusAtStart = focusEvent;
      try {
        const state = await readMainWindowState(host);
        if (signal.aborted || read !== stateRead) return;
        setWindowState({
          maximized: state.isMaximized,
          fullscreen: state.isFullscreen,
          focused: focusAtStart === focusEvent ? state.isFocused : undefined,
        });
      } catch (error) {
        if (!signal.aborted) host.log.warn(`Could not read main window state: ${String(error)}`);
      }
    };

    // Title-bar X and native close (e.g. Alt+F4) converge here. Do not call close()
    // again. App/menu/tray quit can bypass this event entirely in Electron main.
    const onCloseRequested = async () => {
      if (closing || signal.aborted) return;
      closing = true;
      try {
        const behavior = await readCloseBehavior(host, signal);
        if (signal.aborted) return;
        let action: CloseAction | null;
        if (behavior === 'ask') {
          action = await new Promise<CloseAction | null>(resolve => {
            cancelChoice = () => resolve(null);
            setChooseCloseAction(() => (choice: CloseAction | null) => {
              setChooseCloseAction(null);
              resolve(choice);
            });
          });
        } else {
          action = behavior;
        }
        if (!action || signal.aborted || !(await requestDraftGuard())) return;
        await finishMainWindowClose(host, action, signal);
      } catch (error) {
        if (!signal.aborted) reportWindowError(error);
      } finally {
        cancelChoice = undefined;
        closing = false;
      }
    };

    setWindowState({ platform: host.platform });
    const offClose = host.transport.listen(MAIN_WINDOW_CLOSE_REQUESTED, onCloseRequested);
    const offResize = host.window.onResized(syncState);
    const offFocus = host.window.onFocusChanged(focused => {
      focusEvent++;
      setWindowState({ focused });
    });
    void syncState();

    return () => {
      lifetime.abort();
      if (cancelChoice) {
        cancelChoice();
        setChooseCloseAction(null);
      }
      offClose();
      offResize();
      offFocus();
    };
  }, [host]);

  const control = async (action: WindowControl) => {
    if (!host) return;
    try {
      await controlMainWindow(host, action);
    } catch (error) {
      reportWindowError(error);
    }
  };

  return { platform: host?.platform, chooseCloseAction, control };
}
